<script lang="ts">
  import type { DiffView } from "../src/diff";
  import type { ToolLocation } from "../src/protocol";

  import HighlightDiff from "./HighlightDiff.svelte";

  let { diff, openFile, comment, notes }: {
    diff: DiffView;
    notes?: import("svelte").Snippet<[number, number]>;
    comment?: (file: number, index: number) => void;
    openFile: (file: ToolLocation) => void;
  } = $props();
</script>

<div class="diff">
  {#each diff.files as file, fileIndex}
    <button class="path" onclick={() => openFile({ path: file.path })} title={diff.tooltip}>{file.path}</button>
    <div class="code" class:reviewable={!!comment} role="region" aria-label={`Diff for ${file.path}`}>
      <HighlightDiff {file} {fileIndex} {notes} comment={comment ? index => comment?.(fileIndex, index) : undefined} />
    </div>
  {/each}
  {#if diff.note}<div class="note">{diff.note}</div>{/if}
</div>

<style>
  .diff { min-width: 0; }
  .code.reviewable { container-type: inline-size; grid-template-columns: 20px max-content 2ch minmax(max-content, 1fr); }
  .path { display: block; max-width: 100%; border: 0; padding: 3px 0; background: none; color: var(--vscode-textLink-foreground); text-align: left; overflow-wrap: anywhere; }
  .path:hover { text-decoration: underline; }
  .code { display: grid; grid-template-columns: max-content 2ch minmax(max-content, 1fr); overflow-x: auto; border-radius: 4px; background: var(--vscode-textCodeBlock-background); font: var(--vscode-editor-font-size, 12px) var(--vscode-editor-font-family, monospace); line-height: 1.45; }
  .note { color: var(--vscode-descriptionForeground, #999); font-size: 11px; padding-top: 4px; }
</style>
