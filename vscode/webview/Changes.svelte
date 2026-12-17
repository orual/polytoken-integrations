<script lang="ts">
  import { changeSummary, groupChanges, type ChangesOverview, type ChangedFile } from "../src/monitor";
  import type { ToolLocation } from "../src/protocol";
  import Diff from "./Diff.svelte";

  let { changes, openFile, expanded, onexpand }: {
    changes: ChangesOverview;
    openFile: (file: ToolLocation) => void;
    expanded?: boolean;
    onexpand: (open: boolean) => void;
  } = $props();

  const summary = $derived(changeSummary(changes));
  const open = $derived(expanded ?? !summary.compact);
</script>

{#snippet previews(file: ChangedFile)}
  {#each file.previews as preview}
    <Diff diff={{ files: [preview] }} {openFile} />
  {/each}
{/snippet}

{#snippet row(file: ChangedFile, current?: ChangedFile)}
  <details class="change">
    <summary>
      <span class="path" title={file.path}><bdi>{file.path}</bdi></span>
      {#if file.added || file.removed}
        <span class="added">+{file.added}</span>
        <span class="removed">−{file.removed}</span>
      {/if}
      <span class="chevron" aria-hidden="true">›</span>
    </summary>
    {@render previews(file)}
    {#if current}
      <details>
        <summary>Since fork from {changes.workspace?.base}<span class="chevron" aria-hidden="true">›</span></summary>
        {@render previews(current)}
      </details>
    {/if}
  </details>
{/snippet}

{#if summary.count || changes.workspace?.truncated}
<section class="changes" aria-label="Changes">
  <button class="toggle" aria-expanded={open} onclick={() => onexpand(!open)}>
    <strong>{changes.workspace ? "Changes" : "Agent edits"}</strong>
    <span>{summary.count}{changes.workspace?.truncated ? "+" : ""} {summary.count === 1 ? "file" : "files"}</span>
    <span class="totals" title={changes.workspace ? `Workspace since fork from ${changes.workspace.base}` : "Recorded agent edits"}>
      <span>+{summary.added}</span> <span>−{summary.removed}</span>
    </span>
    <span class="chevron" aria-hidden="true">›</span>
  </button>
  {#if open}
    {@const groups = groupChanges(changes)}
    {#if groups.edits.length && changes.workspace}<h3>Agent edits</h3>{/if}
    {#each groups.edits as { file, current } (file.path)}
      {@render row(file, current)}
    {/each}
    {#if groups.other.length}
      <h3 title={changes.workspace?.root}>{groups.edits.length ? "Other changes" : "Changes"} since fork from {changes.workspace?.base}</h3>
      {#each groups.other as file (file.path)}
        {@render row(file)}
      {/each}
    {/if}
    {#if changes.workspace?.truncated}
      <div class="note">Working tree preview truncated.</div>
    {/if}
  {/if}
</section>
{/if}

<style>
  .changes { min-width: 0; padding: 6px 0; }
  .toggle { display: flex; align-items: center; gap: 7px; width: 100%; padding: 4px 0; font-size: 11px; border: 0; background: transparent; color: var(--vscode-descriptionForeground); }
  .toggle strong { color: var(--vscode-foreground); }
  .toggle:hover { background: var(--vscode-list-hoverBackground); }
  .totals { white-space: nowrap; font-variant-numeric: tabular-nums; }
  h3 { font-size: 11px; margin: 8px 0 3px; }
  .note { color: var(--vscode-descriptionForeground); font-size: 11px; overflow-wrap: anywhere; }
  .change { border-bottom: 1px solid var(--vscode-panel-border); padding: 4px 0; }
  summary { display: flex; align-items: baseline; gap: 6px; cursor: pointer; list-style: none; }
  .path { flex: 1; min-width: 0; direction: rtl; text-align: left; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--vscode-textLink-foreground); }
  .added { color: var(--vscode-gitDecoration-addedResourceForeground); }
  .removed { color: var(--vscode-gitDecoration-deletedResourceForeground); }
</style>
