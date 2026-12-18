<script lang="ts">
  import { onMount } from "svelte";
  let { payload, title, disabled, finish }: {
    payload: string; title: string; disabled: boolean; finish: (send: boolean) => void;
  } = $props();
  let dialog: HTMLDialogElement;
  onMount(() => dialog.showModal());
</script>

<dialog bind:this={dialog} aria-labelledby="review-heading" oncancel={() => finish(false)}>
  <header>
    <h2 id="review-heading">Review notes</h2>
    <div>To: {title}</div>
  </header>
  <pre>{payload}</pre>
  <footer>
    <button onclick={() => finish(false)}>Back to editing</button>
    <button class="send" {disabled} onclick={() => finish(true)}>Send notes</button>
  </footer>
</dialog>

<style>
  dialog {
    width: min(620px, 94vw); max-height: 84vh; padding: 0; border-radius: 12px;
    background: var(--vscode-editor-background, #1e1e1e); color: inherit;
    border: 1px solid var(--vscode-panel-border, #8885); box-shadow: 0 12px 42px #0004;
  }
  dialog[open] { display: flex; flex-direction: column; }
  dialog::backdrop { background: #0005; }
  header, footer { padding: 14px 18px; }
  h2 { margin: 0 0 4px; font-size: 15px; }
  header div { opacity: .75; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  pre {
    background: var(--vscode-textCodeBlock-background, #8881); margin: 0; padding: 14px 18px;
    white-space: pre-wrap; overflow-wrap: anywhere; overflow: auto; line-height: 1.6; user-select: text;
  }
  footer { display: flex; justify-content: end; gap: 8px; flex-wrap: wrap; }
  button { padding: 6px 12px; background: none; color: inherit; border: 0; border-radius: 5px; }
  button:hover { background: var(--vscode-toolbar-hoverBackground, #8883); }
  button.send { color: var(--vscode-button-foreground, white); background: var(--vscode-button-background, #0078d4); }
</style>
