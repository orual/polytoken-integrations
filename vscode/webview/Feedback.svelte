<script lang="ts">
  import { onMount } from "svelte";
  import type { HostMessage, ReportAction } from "../src/protocol";

  let { initial, disconnected, result, close, share }: {
    initial: Extract<HostMessage, { type: "report" }>;
    disconnected: boolean;
    result: string;
    close: () => void;
    share: (action: ReportAction, text: string) => void;
  } = $props();
  let dialog: HTMLDialogElement;
  let editor = $state<HTMLTextAreaElement>();
  let mode = $state<ReportAction>("extension");
  let draft = $state("");
  let include = $state(false);
  let waiting = $state(false);
  const busy = $derived(waiting && !result);
  const text = $derived(mode === "copy" ? initial.diagnostics :
    [draft.trim(), include ? initial.diagnostics : ""].filter(Boolean).join("\n\n"));

  onMount(() => {
    mode = initial.diagnosticsOnly ? "copy" : "extension";
    draft = initial.draft;
    dialog.showModal();
    if (!initial.diagnosticsOnly) editor?.focus();
  });

  function dismiss() {
    if (busy) return;
    dialog.close();
    close();
  }

  function submit(action: ReportAction) {
    waiting = true;
    share(action, text);
  }
</script>

<dialog bind:this={dialog} aria-labelledby="feedback-title"
  oncancel={event => { event.preventDefault(); dismiss(); }}>
  <header>
    <h2 id="feedback-title">Feedback and diagnostics</h2>
    <button class="icon-button" disabled={busy} aria-label="Close" onclick={dismiss}>×</button>
  </header>
  <select aria-label="Destination" bind:value={mode} disabled={busy} onchange={() => waiting = false}>
    <option value="extension">VS Code extension · orual</option>
    <option value="upstream" disabled={disconnected}>Polytoken · upstream</option>
    <option value="copy">Local diagnostics</option>
  </select>
  {#if mode === "copy"}
    <p>This summary stays local. Copy it or choose a feedback destination above.</p>
  {:else}
    <p>{mode === "extension"
      ? "For editor, sidebar or webview issues. Copy your report and paste it into a new public GitHub issue. Nothing is posted automatically."
      : "For daemon, CLI or model issues. Review the text before sending it through Polytoken’s external feedback service."}</p>
    <textarea bind:this={editor} aria-label="Report" placeholder="What happened? What did you expect?" rows="5" disabled={busy}
      bind:value={draft} oninput={() => waiting = false}></textarea>
    <label><input type="checkbox" disabled={busy} bind:checked={include} onchange={() => waiting = false} /> Include diagnostic summary</label>
  {/if}
  {#if include || mode === "copy"}<pre>{initial.diagnostics}</pre>{/if}
  <p>No logs, files or conversation history are attached. Check your text for secrets.</p>
  {#if waiting}<div role="status">{result || "Working…"}</div>{/if}
  <footer>
    <button class="terminal-button" disabled={busy || !text} onclick={() => submit("copy")}>Copy</button>
    {#if mode !== "copy"}
      <button class="primary" disabled={busy || !draft.trim() || (mode === "upstream" && disconnected)}
        onclick={() => submit(mode)}>{mode === "extension" ? "Copy & open GitHub ↗" : "Review & send…"}</button>
    {/if}
  </footer>
</dialog>

<style>
  dialog { width: min(460px, 94vw); max-height: 90vh; padding: 16px; border-radius: 7px; color: var(--vscode-foreground, #ddd); background: var(--vscode-editorWidget-background, #252526); border: 1px solid var(--vscode-widget-border, #8885); }
  dialog::backdrop { background: #0006; }
  header, footer, label { display: flex; align-items: center; gap: 8px; }
  header { justify-content: space-between; margin-bottom: 12px; }
  h2 { font-size: 14px; margin: 0; }
  p { color: var(--vscode-descriptionForeground, #aaa); line-height: 1.45; margin: 10px 0; }
  select, textarea, pre { display: block; width: 100%; padding: 7px; border: 1px solid var(--vscode-input-border, #8884); background: var(--vscode-input-background, #191919); color: var(--vscode-input-foreground, inherit); border-radius: 4px; font: inherit; }
  textarea { resize: vertical; margin-bottom: 10px; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.5 var(--vscode-editor-font-family, monospace); user-select: text; }
  footer { justify-content: flex-end; margin-top: 12px; flex-wrap: wrap; }
  footer button { font-size: 12px; padding: 5px 9px; }
  .primary { border: 0; border-radius: 4px; background: var(--vscode-button-background, #1463ae); color: var(--vscode-button-foreground, white); }
  .primary:hover { background: var(--vscode-button-hoverBackground, #1872c6); }
</style>
