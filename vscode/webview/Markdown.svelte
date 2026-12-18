<script lang="ts">
  import { marked, type Token } from "marked";
  import Highlight from "./Highlight.svelte";

  let { text, inline = false, notes }: {
    text: string; inline?: boolean; notes?: import("svelte").Snippet<[number]>;
  } = $props();

  // Treat raw HTML as text. Never hand model content to the HTML parser
  // or load remote images when opening a transcript.
  function tokenize(source: string): Token[] {
    try {
      return inline ? marked.Lexer.lexInline(source) : marked.lexer(source);
    } catch {
      return [{ type: "text", text: source, raw: source }];
    }
  }
</script>

{#snippet render(tokens: Token[] = [])}
  {#each tokens as token}
    {#if token.type === "paragraph"}
      <p>{@render render(token.tokens)}</p>
    {:else if token.type === "heading"}
      <svelte:element this={`h${token.depth}`}>{@render render(token.tokens)}</svelte:element>
    {:else if token.type === "strong"}
      <strong>{@render render(token.tokens)}</strong>
    {:else if token.type === "em"}
      <em>{@render render(token.tokens)}</em>
    {:else if token.type === "del"}
      <del>{@render render(token.tokens)}</del>
    {:else if token.type === "codespan"}
      <code>{token.text}</code>
    {:else if token.type === "code"}
      <pre><code><Highlight source={token.text} language={token.lang ?? ""} /></code></pre>
    {:else if token.type === "blockquote"}
      <blockquote>{@render render(token.tokens)}</blockquote>
    {:else if token.type === "list"}
      <svelte:element this={token.ordered ? "ol" : "ul"} start={token.start || undefined}>
        {#each token.items as item}
          <li>{@render render(item.tokens)}</li>
        {/each}
      </svelte:element>
    {:else if token.type === "checkbox"}
      <input type="checkbox" disabled checked={token.checked} />
    {:else if token.type === "table"}
      <div class="table">
        <table>
          <thead><tr>{#each token.header as cell}<th>{@render render(cell.tokens)}</th>{/each}</tr></thead>
          <tbody>{#each token.rows as row}
            <tr>{#each row as cell}<td>{@render render(cell.tokens)}</td>{/each}</tr>
          {/each}</tbody>
        </table>
      </div>
    {:else if token.type === "link" && /^https?:\/\//i.test(token.href)}
      <a href={token.href} title={token.href} rel="noreferrer noopener">{@render render(token.tokens)}</a>
    {:else if token.type === "link" || token.type === "image"}
      <span title={token.href}>{token.text || token.href}</span>
    {:else if token.type === "br"}
      <br />
    {:else if token.type === "hr"}
      <hr />
    {:else if token.type === "text" && token.tokens}
      {@render render(token.tokens)}
    {:else if token.type !== "space" && token.type !== "def"}
      {"text" in token ? token.text : token.raw}
    {/if}
  {/each}
{/snippet}

<div class="markdown">
  {#if notes}
    {#each tokenize(text) as token, index}
      {#if token.type !== "space" && token.type !== "def"}
        <div class="passage">
          <div data-block={index}>{@render render([token])}</div>
          {@render notes(index)}
        </div>
      {/if}
    {/each}
    {@render notes(-1)}
  {:else}
    {@render render(tokenize(text))}
  {/if}
</div>

<style>
  .markdown { white-space: normal; }
  .markdown:has(.passage) { container-type: inline-size; }
  .passage + .passage { margin-top: .45em; }
  [data-block] { min-width: 0; }
  @container (min-width: 820px) {
    .markdown:has(.passage > :global(aside)) .passage {
      display: grid; grid-template-columns: minmax(0, 1fr) clamp(250px, 30%, 360px);
      column-gap: 22px; align-items: start;
    }
    .passage > :global(aside) { grid-column: 2; }
  }
  .markdown :global(:is(p,ul,ol,blockquote,pre,h1,h2,h3,h4,h5,h6)) { margin: .45em 0; }
  .markdown :global(:is(h1,h2,h3,h4,h5,h6)) { font-size: 1.08em; font-weight: 650; white-space: normal; overflow: visible; }
  .markdown :global(:is(ul,ol)) { padding-inline-start: 1.5em; }
  .markdown :global(:first-child) { margin-top: 0; }
  .markdown :global(:last-child) { margin-bottom: 0; }
  a { color: var(--vscode-textLink-foreground); }
  blockquote { padding-inline-start: .8em; border-inline-start: 2px solid var(--vscode-textBlockQuote-border); }
  code { font: .95em var(--vscode-editor-font-family, monospace); }
  :not(pre) > code { color: var(--vscode-textPreformat-foreground); background: var(--vscode-textPreformat-background, #8882); padding: 1px 3px; border-radius: 3px; }
  pre, .table { max-width: 100%; overflow-x: auto; }
  pre { padding: 7px 9px; background: var(--vscode-textCodeBlock-background); line-height: 1.4; }
  table { border-collapse: collapse; }
  th, td { padding: 3px 7px; border: 1px solid var(--vscode-panel-border, #8884); text-align: left; }
</style>
