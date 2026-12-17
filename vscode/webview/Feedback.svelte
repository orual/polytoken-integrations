<script lang="ts">
  import { onMount } from "svelte";
  import type { HostMessage, ReportAction } from "../src/protocol";
  import { extensionIssue } from "./issue";

  let { initial, disconnected, result, close, share }: {
    initial: Extract<HostMessage, { type: "report" }>;
    disconnected: boolean;
    result: string;
    close: () => void;
    share: (action: ReportAction, text: string) => void;
  } = $props();
  let dialog: HTMLDialogElement;
  let editor = $state<HTMLTextAreaElement>();
  const modes = [
    { value: "extension", label: "Extension" },
    { value: "upstream", label: "Polytoken" },
    { value: "diagnostics", label: "Diagnostics" },
  ] as const;
  let mode = $state<typeof modes[number]["value"]>("extension");
  let draft = $state("");
  let include = $state(false);
  let waiting = $state(false);
  const busy = $derived(waiting && !result);
  const text = $derived(mode === "diagnostics" ? initial.diagnostics :
    [draft.trim(), include ? initial.diagnostics : ""].filter(Boolean).join("\n\n"));
  const issue = $derived(extensionIssue(text));

  onMount(() => {
    mode = initial.diagnosticsOnly ? "diagnostics" : "extension";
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
    <h2 id="feedback-title">Feedback</h2>
    <button class="icon-button" disabled={busy} aria-label="Close" onclick={dismiss}>×</button>
  </header>
  <div class="modes" role="group" aria-label="Feedback destination">
    {#each modes as item}
      <button aria-pressed={mode === item.value} disabled={busy || (item.value === "upstream" && disconnected)}
        onclick={() => { mode = item.value; waiting = false; }}>{item.label}</button>
    {/each}
  </div>
  {#if mode !== "diagnostics"}
    {#if mode === "extension"}
      <p>Maintainer: orual · <a href="https://bsky.app/profile/nonbinary.computer" title="@nonbinary.computer">Bluesky ↗</a>
        · <a href="https://discord.gg/5fhv7mxEUZ">Polytoken Discord ↗</a></p>
    {:else}
      <p>Daemon, CLI or model feedback for the Polytoken team.</p>
    {/if}
    <textarea bind:this={editor} aria-label="Report" placeholder="What happened? What did you expect?" rows="5" disabled={busy}
      bind:value={draft} oninput={() => waiting = false}></textarea>
    <label><input type="checkbox" disabled={busy} bind:checked={include} onchange={() => waiting = false} /> Include diagnostics</label>
  {/if}
  {#if include || mode === "diagnostics"}<pre>{initial.diagnostics}</pre>{/if}
  {#if mode === "extension"}
    <p>{issue.prefilled ? "GitHub receives your text in the URL. Review before posting." : "Too long for a link. Copy your report and paste it into GitHub."}</p>
  {/if}
  {#if waiting}<div role="status">{result || "Working…"}</div>{/if}
  <footer>
    <button class="terminal-button" disabled={busy || !text} onclick={() => submit("copy")}>Copy</button>
    {#if mode === "extension"}
      <a class="primary" href={draft.trim() && !busy ? issue.url : undefined} aria-disabled={busy || !draft.trim()}>New GitHub issue ↗</a>
    {:else if mode === "upstream"}
      <button class="primary" disabled={busy || !draft.trim() || disconnected}
        onclick={() => submit("upstream")}>Review & send…</button>
    {/if}
  </footer>
</dialog>

<style>
  dialog {
    width: min(460px, 94vw); padding: 16px; border-radius: 7px;
    margin-block: max(5vh, 50vh - 290px) auto; max-height: min(90vh, 50vh + 265px);
    color: var(--vscode-foreground, #ddd); background: var(--vscode-editorWidget-background, #252526);
    border: 1px solid var(--vscode-widget-border, #8885);
  }
  dialog::backdrop { background: #0006; }
  header, footer, label { display: flex; align-items: center; gap: 8px; }
  header { justify-content: space-between; margin-bottom: 12px; }
  h2 { font-size: 14px; margin: 0; }
  p { color: var(--vscode-descriptionForeground, #aaa); line-height: 1.45; margin: 10px 0; }
  .modes { display: flex; gap: 2px; background: var(--vscode-input-background, #191919); padding: 3px; border-radius: 6px; }
  .modes button { flex: 1; padding: 5px 2px; border: 0; border-radius: 4px; color: inherit; background: transparent; font-size: 12px; }
  .modes button:hover:enabled { background: var(--vscode-toolbar-hoverBackground, #8884); }
  .modes button[aria-pressed="true"] { background: var(--vscode-button-secondaryBackground, #555563); color: var(--vscode-button-secondaryForeground, white); }
  a { color: var(--vscode-textLink-foreground, #89bcff); text-decoration: none; }
  p a:hover { text-decoration: underline; }
  textarea, pre { display: block; width: 100%; padding: 7px; border: 1px solid var(--vscode-input-border, #8884); background: var(--vscode-input-background, #191919); color: var(--vscode-input-foreground, inherit); border-radius: 4px; font: inherit; }
  textarea { resize: vertical; margin-bottom: 10px; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.5 var(--vscode-editor-font-family, monospace); user-select: text; }
  footer { justify-content: flex-end; margin-top: 12px; flex-wrap: wrap; }
  footer button, footer a { font-size: 12px; padding: 5px 9px; }
  a[aria-disabled="true"] { opacity: .5; cursor: not-allowed; }
  .primary { border: 0; border-radius: 4px; background: var(--vscode-button-background, #1463ae); color: var(--vscode-button-foreground, white); }
  .primary:hover { background: var(--vscode-button-hoverBackground, #1872c6); }
</style>
