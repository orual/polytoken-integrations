<script lang="ts">
  import type { ShellEntry } from "../src/shell";
  import Highlight from "./Highlight.svelte";
  import { ansiRuns } from "./ansi";
  import { disclosure } from "./disclosure";

  let { run, stdout, stderr, copy, collapsed = false, searching = false, folds = new Map<string, boolean>(), follow = () => {} }: {
    copy: (text: string) => void;
    run?: ShellEntry;
    folds?: Map<string, boolean>;
    collapsed?: boolean;
    searching?: boolean;
    stdout?: string;
    stderr?: string;
    follow?: (node: HTMLElement) => void | { destroy: () => void };
  } = $props();
  const output = $derived(run?.stdout ?? stdout);
  const errors = $derived(run?.stderr ?? stderr);
  function copyOutput() {
    const separator = output && errors && !output.endsWith("\n") ? "\n" : "";
    copy(ansiRuns((output ?? "") + separator + (errors ?? "")).map(part => part.text).join(""));
  }
  const failed = $derived(run?.status === "Failed" || (run?.exitCode !== undefined && run.exitCode !== 0));
</script>

{#snippet actions()}
  <span class="actions">
    {#if run}
      <button aria-label="Copy command" title="Copy command" onclick={event => {
        event.preventDefault();
        copy(run.command);
      }}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m2 4 4 4-4 4m6 0h6"/></svg>
      </button>
    {/if}
    {#if output || errors}
      <button aria-label="Copy output" title="Copy output" onclick={event => {
        event.preventDefault();
        copyOutput();
      }}>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="5.5" y="5.5" width="9" height="9" rx="1" /><path d="M10.5 4V2.5q0-1-1-1h-7q-1 0-1 1v7q0 1 1 1H4" />
        </svg>
      </button>
    {/if}
  </span>
{/snippet}

{#snippet coloured(text: string)}
  {#each ansiRuns(text) as part}<span style:color={part.colour} style:background-color={part.background}>{part.text}</span>{/each}
{/snippet}

{#snippet streams()}
  {#if output || errors}
    <div class="output">
      {#if output}<pre>{@render coloured(output)}</pre>{/if}
      {#if errors}<pre aria-label="Standard error">{@render coloured(errors)}</pre>{/if}
    </div>
  {:else if run?.status !== "Running"}
    <div class="empty-output">No output</div>
  {/if}
{/snippet}

{#if run}
  <details class="terminal code-frame" data-edit-call={run.editCallId} use:disclosure={{ id: run.id, folds, preferred: !collapsed }}>
    <summary title={run.command}>
      <span class="command"><Highlight language="bash" source={run.command} /></span>
      <span class="meta">
        {@render actions()}
        <span data-source={run.source}>{run.source}</span>
        {#if run.durationMs !== undefined}
          <span>{run.durationMs < 1000 ? `${run.durationMs}ms` : `${(run.durationMs / 1000).toFixed(1)}s`}</span>
        {/if}
        {#if failed || (run.status && run.status !== "Completed")}
          <span class:failed>{run.exitCode !== undefined ? `Exit ${run.exitCode}` : run.status}</span>
        {/if}
        <span class="chevron" aria-hidden="true">›</span>
      </span>
    </summary>
    {#if searching || (folds.get(run.id) ?? !collapsed)}
      <div class="viewport">
        {@render streams()}
        {#if run.details}
          <details class="metadata">
            <summary>Details<span class="chevron" aria-hidden="true">›</span></summary>
            <pre>{run.details}</pre>
          </details>
        {/if}
      </div>
    {/if}
  </details>
{:else}
  <div class="terminal code-frame viewport job-output" use:follow>
    {@render actions()}
    {@render streams()}
  </div>
{/if}

<style>
  .terminal {
    min-width: 0;
    margin: 5px 0 5px 24px;
    color: var(--vscode-foreground);
    font: 12px/1.1 var(--vscode-editor-font-family, monospace);
  }
  .viewport { max-height: 35vh; overflow: auto; overscroll-behavior-x: contain; }
  .actions { display: flex; opacity: 0; }
  .terminal:hover .actions, .actions:focus-within { opacity: 1; }
  .actions button { display: grid; place-items: center; width: 20px; height: 18px; padding: 0; border: 0; border-radius: 3px; background: transparent; color: inherit; }
  .actions button:hover { background: var(--vscode-toolbar-hoverBackground, #8883); color: var(--vscode-foreground); }
  .actions svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-linejoin: round; }
  .job-output .actions { float: right; position: sticky; top: 0; right: 4px; }
  .terminal > summary { display: flex; align-items: baseline; gap: 8px; cursor: pointer; padding: 6px 4px 6px 9px; list-style: none; }
  .terminal[open] > summary { padding-bottom: 0; }
  .command { flex: 1; min-width: 0; color: var(--vscode-descriptionForeground, #aaa); }
  .terminal:not([open]) .command { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .terminal[open] .command { white-space: pre-wrap; overflow-wrap: anywhere; }
  .meta { display: flex; align-items: center; gap: 7px; white-space: nowrap; color: var(--vscode-descriptionForeground, #aaa); font: 11px var(--vscode-font-family, system-ui); font-variant-numeric: tabular-nums; }
  [data-source="Private"] { color: var(--vscode-terminal-ansiCyan, #59bacc); }
  [data-source="Shared"] { color: var(--vscode-terminal-ansiYellow, #dbad58); }
  [data-source="Agent"] { color: var(--vscode-terminal-ansiMagenta, #c38bdd); }
  .terminal[open] > summary .chevron { transform: rotate(90deg); }
  .output { width: max-content; min-width: 100%; padding: 0 9px 6px; }
  .viewport:has(> .metadata) .output { padding-bottom: 0; }
  pre { margin: 0; font: inherit; white-space: pre; overflow-wrap: normal; }
  .failed { color: var(--vscode-terminal-ansiRed, var(--vscode-errorForeground, #eb7777)); }
  .metadata, .empty-output { padding: 0 9px 6px; color: var(--vscode-descriptionForeground, #aaa); font-size: 11px; }
  .metadata summary { display: flex; align-items: center; gap: 3px; cursor: pointer; list-style: none; font-family: var(--vscode-font-family, system-ui); }
  .job-output { margin: 0; padding-top: 6px; max-height: 24vh; }
</style>
