<script lang="ts">
  import { groupChanges, type ChangesOverview, type ChangedFile } from "../src/monitor";
  import type { ToolLocation } from "../src/protocol";
  import Diff from "./Diff.svelte";

  let { changes, openFile }: {
    changes: ChangesOverview;
    openFile: (file: ToolLocation) => void;
  } = $props();

  let groups = $derived(groupChanges(changes));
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

{#if groups.edits.length || groups.other.length || changes.workspace?.truncated}
<section class="changes" aria-label="Changes">
  {#if groups.edits.length}
    <h3>Agent edits</h3>
    {#each groups.edits as { file, current } (file.path)}
      {@render row(file, current)}
    {/each}
  {/if}
  {#if groups.other.length}
    <h3 title={changes.workspace?.root}>{groups.edits.length ? "Other changes" : "Changes"} since fork from {changes.workspace?.base}</h3>
    {#each groups.other as file (file.path)}
      {@render row(file)}
    {/each}
  {/if}
  {#if changes.workspace?.truncated}
    <div class="note">Working tree preview truncated.</div>
  {/if}
</section>
{/if}

<style>
  .changes { min-width: 0; padding: 6px 0; }
  h3 { font-size: 11px; margin: 8px 0 3px; }
  .note { color: var(--vscode-descriptionForeground); font-size: 11px; overflow-wrap: anywhere; }
  .change { border-bottom: 1px solid var(--vscode-panel-border); padding: 4px 0; }
  summary { display: flex; align-items: baseline; gap: 6px; cursor: pointer; list-style: none; }
  .path { flex: 1; min-width: 0; direction: rtl; text-align: left; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--vscode-textLink-foreground); }
  .added { color: var(--vscode-gitDecoration-addedResourceForeground); }
  .removed { color: var(--vscode-gitDecoration-deletedResourceForeground); }
</style>
