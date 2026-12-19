<script lang="ts">
  import { tick } from "svelte";
  import UserAvatar from "./UserAvatar.svelte";
  import type { AttachmentInfo, FileMatches, TranscriptEntry } from "../src/protocol";
  import { promptHistory } from "../src/promptHistory";
  import { referenceAt, references, type Catalogue, type Suggestion } from "./references";

  import type { Setting as SettingName, Settings } from "../src/commands";

  let {
    draft = $bindable(""), shell = $bindable(), allowShell, disabled, send, commands, settings, githubId, inline,
    files, sessionId, addFiles, removeFile, matches, catalogue, searchFiles, messages, searchHistory,
    restoredLayout, saveLayout
  }: {
    messages: TranscriptEntry[];
    searchHistory: () => void;
    matches?: FileMatches;
    catalogue?: Catalogue;
    searchFiles: (query: string) => void;
    files: AttachmentInfo[];
    restoredLayout: { index: number; offset: number }[];
    saveLayout: (positions: { index: number; offset: number }[]) => void;
    sessionId?: string;
    addFiles: (files: File[]) => void;
    removeFile: (id: number) => void;
    githubId?: string;
    inline: boolean;
    draft: string;
    shell?: "private" | "shared";
    allowShell: boolean;
    disabled: boolean;
    send: (interrupt?: boolean) => void;
    commands: { name: string; description: string }[];
    settings: Settings;
  } = $props();

  const id = $props.id();
  let editor: HTMLDivElement;
  let insertion: Range | undefined;
  let collapsed = $state(true);
  let caret = $state(0);
  let focused = $state(false);
  let dismissed = $state(false);
  let selected = $state(0);
  let adjustment = $state<{ value: string; level: string }>();
  let browsing: { prompts: string[]; index: number } | undefined;

  function chips() {
    return Array.from(editor.querySelectorAll<HTMLElement>("[data-attachment]"));
  }

  export function fileIds() {
    return chips().map(node => Number(node.dataset.attachment));
  }

  // IDs are allocated by the current host. Persist the file's position in
  // attachment order, plus its UTF-16 offset in the plain-text draft.
  function rememberChips(nodes = chips()) {
    const prefix = document.createRange();
    prefix.selectNodeContents(editor);
    saveLayout(nodes.map(node => {
      prefix.setEndBefore(node);
      return { index: files.findIndex(file => file.id === Number(node.dataset.attachment)), offset: prefix.toString().length };
    }));
  }

  function place(range: Range) {
    range.collapse(false);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    insertion = range.cloneRange();
  }

  export function focusEnd() {
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    place(range);
    editor.scrollIntoView({ block: "nearest" });
  }

  export function dropAt(x: number, y: number) {
    const range = document.caretRangeFromPoint(x, y);
    if (range && editor.contains(range.startContainer)) place(range);
    else focusEnd();
  }

  // Only the text belongs in the draft. Each attachment is a single non-editable
  // node whose bytes stay with the extension host.
  function chip(file: AttachmentInfo) {
    const node = document.createElement("span");
    node.contentEditable = "false";
    node.dataset.attachment = String(file.id);
    node.dataset.vscodeContext = JSON.stringify({ webviewSection: "attachment", sessionId,
      attachmentId: file.id, preventDefaultContextMenuItems: true });
    node.title = `${file.name} · ${file.size.toLocaleString()} bytes`;
    node.setAttribute("aria-label", file.name);
    node.setAttribute("role", "img");
    if (file.preview) {
      const img = document.createElement("img");
      img.src = file.preview;
      img.alt = file.name;
      img.draggable = false;
      node.append(img);
    } else {
      node.dataset.filename = file.name;
    }
    return node;
  }

  let initial = true;
  $effect(() => {
    if (!editor || !sessionId) return;
    if (initial && files.length && restoredLayout.length === files.length) {
      let offset = 0;
      editor.replaceChildren();
      for (const position of restoredLayout) {
        const file = files[position.index];
        if (!file || position.offset < offset || position.offset > draft.length) continue;
        editor.append(draft.slice(offset, position.offset), chip(file));
        offset = position.offset;
      }
      editor.append(draft.slice(offset));
    }
    initial = false;
    const changed = editor.textContent !== draft;
    if (changed) {
      editor.replaceChildren(document.createTextNode(draft));
      insertion = undefined;
    }
    if (!files.length && !editor.childElementCount) return;
    const pending = new Map(files.map(file => [file.id, file]));
    const existing = chips();
    for (const node of existing) {
      if (!pending.delete(Number(node.dataset.attachment))) node.remove();
    }
    if (!pending.size) {
      if (existing.length !== files.length) rememberChips();
      return;
    }
    const range = insertion?.cloneRange() ?? document.createRange();
    if (!editor.contains(range.startContainer)) range.selectNodeContents(editor);
    range.collapse(false);
    for (const file of pending.values()) {
      const node = chip(file);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
    }
    rememberChips();
    if (!changed && !disabled) {
      editor.focus();
      place(range);
    }
  });

  function input() {
    browsing = undefined;
    draft = editor.textContent ?? "";
    if (files.length) {
      const nodes = chips();
      rememberChips(nodes);
      for (const file of files) if (!nodes.some(node => Number(node.dataset.attachment) === file.id)) removeFile(file.id);
    }
    updateCaret();
  }

  let reference = $derived(!shell && focused && !disabled && !dismissed && collapsed
    ? referenceAt(draft.slice(0, caret)) : undefined);
  let fileQuery = $derived(reference && !reference.kind && reference.query.length <= 1024 ? reference.query : undefined);
  let results = $derived(fileQuery !== undefined && matches?.query === fileQuery ? matches : undefined);
  $effect(() => {
    const query = fileQuery;
    if (query === undefined) return;
    const timer = setTimeout(() => searchFiles(query), 100);
    return () => clearTimeout(timer);
  });
  $effect(() => {
    if (!results?.building) return;
    const query = results.query;
    const timer = setTimeout(() => searchFiles(query), 500);
    return () => clearTimeout(timer);
  });

  let completion = $derived.by(() => {
    if (shell || !focused || disabled || dismissed || !collapsed) return null;
    if (reference) return {
      start: reference.start,
      items: references(reference, results?.files ?? [], catalogue, settings.model?.options ?? []),
    };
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
    const argument = /^\/(models?|facet|reasoning|permissions?|goal|notifications|auto-handoff)[ \t]+([^\n]*)$/.exec(before);
    if (!argument) return null;
    const name = argument[1].replace(/s$/, "");
    const options = name === "goal" ? ["set", "pause", "resume", "clear"].map(value => ({ value, label: value }))
      : name === "notification" || name === "auto-handoff" ? ["status", "on", "off"].map(value => ({ value, label: value }))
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
  let highlighted = $derived(items[active]);
  let level = $derived(adjustment && adjustment.value === highlighted?.value ? adjustment.level : highlighted?.model?.defaultLevel);
  let token = $derived(draft.slice(completion?.start ?? 0));
  let exact = $derived(items.some(item => item.value === token));

  function updateCaret() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !editor.contains(selection.anchorNode)) return;
    insertion = selection.getRangeAt(0).cloneRange();
    collapsed = selection.isCollapsed;
    const prefix = insertion.cloneRange();
    prefix.selectNodeContents(editor);
    prefix.setEnd(insertion.startContainer, insertion.startOffset);
    caret = prefix.toString().length;
    dismissed = false;
    selected = 0;
    adjustment = undefined;
  }

  async function choose(item: Suggestion) {
    if (!completion) return;
    const start = completion.start;
    if (reference && insertion) {
      // Replace only the reference, leaving inline attachments and surrounding text intact.
      const range = insertion.cloneRange();
      let left = caret - start;
      let node: Node | null = range.startContainer;
      let offset = range.startOffset;
      if (node === editor) {
        node = editor.childNodes[offset - 1];
        offset = node?.textContent?.length ?? 0;
      }
      while (node?.nodeType === Node.TEXT_NODE && offset < left) {
        left -= offset;
        node = node.previousSibling;
        offset = node?.textContent?.length ?? 0;
      }
      if (!node || node.nodeType !== Node.TEXT_NODE) return;
      range.setStart(node, offset - left);
      const suffix = draft.slice(caret);
      const effort = adjustment?.value === item.value ? `(${adjustment.level})` : "";
      const text = document.createTextNode(item.value + effort + (/^[\s.,;:!?)]/.test(suffix) ? "" : " "));
      range.deleteContents();
      range.insertNode(text);
      range.setStartAfter(text);
      editor.focus();
      place(range);
      input();
      dismissed = true;
      return;
    }
    const remaining = draft.slice(caret);
    const suffix = start === 0
      ? remaining.replace(/^[^\s]*/, "")
      : remaining.replace(/^[^\n]*/, "");
    const insert = item.value + (start === 0 && !suffix.startsWith(" ") ? " " : "");
    draft = draft.slice(0, start) + insert + suffix;
    caret = start + insert.length;
    dismissed = start !== 0;
    await tick();
    editor.focus();
    const first = editor.firstChild;
    if (first?.nodeType === Node.TEXT_NODE) {
      const range = document.createRange();
      range.setStart(first, Math.min(caret, first.textContent?.length ?? 0));
      place(range);
    }
  }

  function browseHistory(event: KeyboardEvent) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || files.length || disabled) return false;
    if (browsing && draft !== browsing.prompts[browsing.index]) browsing = undefined;
    if (!browsing) {
      // Leave Up/Down to the editor whenever there is a draft to navigate.
      if (event.key !== "ArrowUp" || draft || open) return false;
      const prompts = promptHistory(messages).map(entry => entry.text);
      if (!prompts.length) return false;
      browsing = { prompts, index: -1 };
    }
    if (event.key === "ArrowUp") browsing.index = Math.min(browsing.index + 1, browsing.prompts.length - 1);
    else if (event.key === "ArrowDown") browsing.index--;
    else if (event.key === "Escape") browsing.index = -1;
    else return false;
    event.preventDefault();
    event.stopPropagation();
    draft = browsing.prompts[browsing.index] ?? "";
    dismissed = true;
    if (browsing.index < 0) browsing = undefined;
    void tick().then(focusEnd);
    return true;
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.isComposing || disabled) return;
    if (event.key === "!" && !event.ctrlKey && !event.altKey && !event.metaKey && !draft && allowShell) {
      event.preventDefault();
      if (!event.repeat) shell = !shell ? "private" : shell === "private" ? "shared" : undefined;
      return;
    }
    if (shell) {
      if (event.key === "Escape" || (event.key === "Backspace" && !draft)) {
        event.preventDefault();
        event.stopPropagation();
        draft = "";
        shell = undefined;
      } else if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        send();
      }
      return;
    }
    if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "r") {
      event.preventDefault();
      event.stopPropagation();
      browsing = undefined;
      searchHistory();
      return;
    }
    if (browseHistory(event)) return;
    browsing = undefined;
    const levels = highlighted?.model?.levels;
    if (levels && levels.length > 1 && !event.ctrlKey && !event.metaKey && !event.altKey &&
        (event.key === "[" || event.key === "]")) {
      event.preventDefault();
      const current = levels.indexOf(level ?? "");
      const next = event.key === "]" ? current + 1 : Math.max(0, current) - 1;
      adjustment = { value: highlighted.value, level: levels[(next + levels.length) % levels.length] };
      return;
    }
    if (event.key === "Backspace" || event.key === "Delete") {
      updateCaret();
      if (!insertion || !collapsed) return;
      const { startContainer: node, startOffset: offset } = insertion;
      const back = event.key === "Backspace";
      let adjacent: Node | null = node === editor ? editor.childNodes[offset - Number(back)] :
        back && offset === 0 ? node.previousSibling :
        !back && offset === node.textContent?.length ? node.nextSibling : null;
      while (adjacent?.nodeType === Node.TEXT_NODE && !adjacent.textContent) {
        adjacent = back ? adjacent.previousSibling : adjacent.nextSibling;
      }
      if (adjacent instanceof HTMLElement && adjacent.dataset.attachment) {
        event.preventDefault();
        removeFile(Number(adjacent.dataset.attachment));
      }
      return;
    }
    if (event.key === "Enter" && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) send(true);
    } else if ((open || reference) && event.key === "Escape") {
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
  {#if shell}
    <div class="shell-label" role="status">{shell === "private" ? "! Private shell" : "!! Share with agent"} · Esc to exit</div>
  {:else if inline}
    <button class="prompt-avatar" tabindex="-1" aria-label="Focus reply" onclick={focusEnd}><UserAvatar {githubId} /></button>
  {/if}
  <div class="prompt-editor" id="{id}-prompt" bind:this={editor} role="textbox" aria-multiline="true" tabindex={disabled ? -1 : 0}
    aria-label={shell ? "Shell command" : "Message Polytoken"} contenteditable={disabled ? "false" : "plaintext-only"}
    onpaste={event => {
      if (event.clipboardData?.files.length) {
        event.preventDefault();
        updateCaret();
        addFiles(Array.from(event.clipboardData.files));
      }
    }}
    oninput={input} onclick={() => { browsing = undefined; updateCaret(); }} onkeyup={event => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) updateCaret();
    }} onfocus={() => { focused = true; updateCaret(); }} onblur={() => { focused = false; }}
    onkeydown={onKeydown}
    aria-autocomplete="list" aria-controls={open ? `${id}-suggestions` : undefined}
    aria-activedescendant={open ? `${id}-option-${active}` : undefined}></div>
  {#if open}
    <div id="{id}-suggestions" class="suggestions" role="listbox" aria-label={reference ? "Reference suggestions" : "Slash command suggestions"}>
      {#each items as item, index}
        <div id="{id}-option-{index}" role="option" tabindex="-1" aria-selected={index === active}
          class:active={index === active} onpointerdown={event => event.preventDefault()}
          onclick={() => choose(item)} onkeydown={event => {
            if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void choose(item); }
          }}>
          <span>{item.label}</span>
          {#if index === active && item.model && item.model.levels.length > 1}
            <span class="description">[ ] reasoning: {level === "t" ? "on" : level ?? "default"}</span>
          {:else if item.description}<span class="description">{item.description}</span>{/if}
        </div>
      {/each}
    </div>
  {/if}
  {#if results?.failed || results?.building || results?.truncated}
    <div class="search-status" role="status">{results.failed ? "File search unavailable" : results.building ? "Indexing files…" : "Type more to narrow the results"}</div>
  {/if}
</div>

<style>
  .shell-label { color: var(--vscode-descriptionForeground, #aaa); font-size: 11px; margin-bottom: 4px; }
  .suggestions {
    max-height: min(240px, 40vh);
    overflow-y: auto;
    border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, #555));
    border-radius: 5px;
    background: var(--vscode-editorSuggestWidget-background, var(--vscode-editorWidget-background, #252526));
    color: var(--vscode-editorSuggestWidget-foreground, var(--vscode-foreground));
  }
  .suggestions [role="option"] { display: flex; gap: 10px; padding: 5px 8px; cursor: pointer; }
  .suggestions [role="option"] span:first-child { overflow-wrap: anywhere; }
  .search-status { color: var(--vscode-descriptionForeground); font-size: 11px; padding: 4px; }
  .suggestions [role="option"].active, .suggestions [role="option"]:hover {
    background: var(--vscode-list-activeSelectionBackground, #094771);
    color: var(--vscode-list-activeSelectionForeground, white);
  }
  .description { margin-left: auto; opacity: .8; overflow-wrap: anywhere; }
</style>
