<script lang="ts">
  import { requestHighlight, segments, visible, type HighlightRange } from "./highlight";

  let { source, language }: { source: string; language: string } = $props();
  let active = $state(false);
  let ranges = $state.raw<HighlightRange[]>([]);
  $effect(() => {
    ranges = [];
    if (active) return requestHighlight(language, source, result => { ranges = result; });
  });
</script>

<span use:visible={() => { active = true; }}>{#each segments(source, ranges) as part}<span class={`syntax-${part.kind}`}>{part.text}</span>{/each}</span>

<style>
  :global(.syntax-keyword) { color: var(--vscode-symbolIcon-keywordForeground, #c586c0); }
  :global(.syntax-string) { color: var(--vscode-symbolIcon-stringForeground, #ce9178); }
  :global(.syntax-comment) { color: var(--vscode-descriptionForeground, #888); font-style: italic; }
  :global(.syntax-number), :global(.syntax-constant), :global(.syntax-boolean) { color: var(--vscode-symbolIcon-numberForeground, #b5cea8); }
  :global(.syntax-function), :global(.syntax-method) { color: var(--vscode-symbolIcon-functionForeground, #dcdcaa); }
  :global(.syntax-type), :global(.syntax-class) { color: var(--vscode-symbolIcon-classForeground, #4ec9b0); }
  :global(.syntax-variable), :global(.syntax-property) { color: var(--vscode-symbolIcon-variableForeground, inherit); }
  :global(.syntax-operator), :global(.syntax-punctuation) { color: var(--vscode-editor-foreground); }
</style>
