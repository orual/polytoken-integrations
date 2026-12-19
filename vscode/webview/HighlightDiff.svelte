<script lang="ts">
  import type { DiffFile } from "../src/diff";
  import { requestHighlight, segments, visible, type HighlightRange } from "./highlight";

  let { file, fileIndex, comment, notes }: {
    notes?: import("svelte").Snippet<[number, number]>;
    file: DiffFile; fileIndex: number; comment?: (index: number) => void;
  } = $props();
  let active = $state(false);
  let oldRanges = $state.raw<HighlightRange[]>([]);
  let newRanges = $state.raw<HighlightRange[]>([]);
  let sides = $derived.by(() => {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    const offsets: { old?: number; new?: number }[] = [];
    let oldOffset = 0;
    let newOffset = 0;
    for (const line of file.lines) {
      const offset: { old?: number; new?: number } = {};
      if (line.kind !== "hunk") {
        if (line.kind !== "added") {
          offset.old = oldOffset;
          oldLines.push(line.text);
          oldOffset += line.text.length + 1;
        }
        if (line.kind !== "removed") {
          offset.new = newOffset;
          newLines.push(line.text);
          newOffset += line.text.length + 1;
        }
      }
      offsets.push(offset);
    }
    return { old: oldLines.join("\n"), new: newLines.join("\n"), offsets };
  });
  $effect(() => {
    oldRanges = [];
    newRanges = [];
    if (!active) return;
    const language = file.path.split(".").at(-1) ?? "";
    const cancelOld = requestHighlight(language, sides.old, result => { oldRanges = result; });
    const cancelNew = requestHighlight(language, sides.new, result => { newRanges = result; });
    return () => { cancelOld(); cancelNew(); };
  });
</script>

<div class="lines" use:visible={() => { active = true; }}>
  {#each file.lines as line, index}
    {#if line.kind === "hunk"}
      <div class="hunk">{line.text}</div>
    {:else}
      <div class="line" data-diff-row="{fileIndex}:{index}" class:added={line.kind === "added"} class:removed={line.kind === "removed"}>
        {#if comment}
          <button class="comment" title="Comment on this line" aria-label={`Comment on ${line.kind} line ${line.newLine ?? line.oldLine ?? ""}`}
            onclick={() => comment?.(index)}>+</button>
        {/if}
        <span class="number" title={line.kind === "removed" ? "Original line" : "Updated line"}>{line.newLine ?? line.oldLine ?? ""}</span>
        <span class="sign">{line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}</span>
        <span class="text">{#each segments(line.text, line.kind === "removed" ? oldRanges : newRanges, (line.kind === "removed" ? sides.offsets[index].old : sides.offsets[index].new) ?? 0) as part}<span class={`syntax-${part.kind}`}>{part.text}</span>{/each}</span>
      </div>
      {@render notes?.(fileIndex, index)}
    {/if}
  {/each}
</div>

<style>
  .lines { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; }
  .line { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; }
  .comment {
    position: sticky; left: 0; border: 0; padding: 0; border-radius: 3px; font-weight: bold;
    background: var(--vscode-button-background, #0078d4); color: var(--vscode-button-foreground, white);
    opacity: 0;
  }
  .line:hover .comment, .comment:focus-visible { opacity: 1; }
  .added { background: var(--vscode-diffEditor-insertedLineBackground, #2ea04326); }
  .removed { background: var(--vscode-diffEditor-removedLineBackground, #f8514926); }
  .number { font-variant-numeric: tabular-nums; text-align: right; padding-inline: 1ch .5ch; color: var(--vscode-editorLineNumber-foreground, #888); user-select: none; }
  .sign { text-align: center; user-select: none; }
  .added .sign { color: var(--vscode-gitDecoration-addedResourceForeground, #73c991); }
  .removed .sign { color: var(--vscode-gitDecoration-deletedResourceForeground, #f48771); }
  .text { white-space: pre; padding-right: 1ch; }
  .hunk { grid-column: 1 / -1; color: var(--vscode-descriptionForeground, #999); background: var(--vscode-editorWidget-background); white-space: pre; padding: 1px 1ch; }
</style>
