<script lang="ts">
  import type { TranscriptSettings, StreamPart, ToolLocation, TranscriptEntry, TranscriptQuote, ReviewComment, DiscussionAction } from "../src/protocol";
  import { diffQuote } from "../src/diff";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { flushSync, untrack } from "svelte";
  import { estimatedRowHeight, historyRows, pageSize, pageStart, promptBeyond, recentStart } from "./history";
  import { readingPosition, restoreReading } from "./reading";
  import { modelIcons } from "./modelIcons";
  import { visible } from "./highlight";
  import { toolText } from "./toolText";
  import { disclosure, recentToolsStart } from "./disclosure";
  import Markdown from "./Markdown.svelte";
  import Diff from "./Diff.svelte";
  import Terminal from "./Terminal.svelte";
  import UserAvatar from "./UserAvatar.svelte";
  import TranscriptComment from "./TranscriptComment.svelte";
  import ReviewCard from "./ReviewCard.svelte";

  let { messages, streaming, openFile, githubId, model, models, rewind, copy, transcriptSettings, promptImages,
    previews, previewAttachment, openAttachment, comment, comments = [], submitting, updateComment, discuss,
    searching = false, paged = false, initialId, folds = new SvelteMap<string, boolean>() }: {
    paged?: boolean;
    initialId?: string;
    comments?: ReviewComment[];
    discuss?: (action: DiscussionAction) => void;
    submitting?: boolean;
    updateComment?: (key: string, comment: string | null) => void;
    comment?: (source: TranscriptQuote, comment: string) => void;
    folds?: Map<string, boolean>;
    searching?: boolean;
    previews?: Record<string, string>;
    previewAttachment?: (path: string) => void;
    openAttachment?: (path: string) => void;
    copy: (text: string) => void;
    promptImages?: Record<string, string[]>;
    transcriptSettings: TranscriptSettings;
    rewind?: (messageId: string) => void;
    model?: string;
    models?: { value: string; label: string }[];
    githubId?: string;
    messages: TranscriptEntry[];
    streaming: StreamPart[];
    openFile: (file: ToolLocation) => void;
  } = $props();
  const labels = $derived(new Map(models?.map(option => [option.value, option.label])));
  const autoHideThoughts = $derived(transcriptSettings.autoHideThoughts);
  // A saved anchor can outlive its passage. Only fold replies into cards
  // that actually rendered, and keep replies with their own notes as roots.
  const mounted = new SvelteSet<string>();
  function registerDiscussion(key: string) {
    mounted.add(key);
    return () => { mounted.delete(key); };
  }
  function inlineReply(row: TranscriptEntry) {
    return (row.kind === "assistant" || row.kind === "user") && row.replyTo &&
      mounted.has(row.replyTo.id) && !byMessage.has(row.id);
  }
  let tail = $state(untrack(() => paged ? recentStart(messages.length) : 0));
  const loaded = new SvelteSet<number>();
  const rendered = $derived(historyRows(messages, tail, loaded).filter(row => !row.message || !inlineReply(row.message)));

  export function includeMessage(id: string) {
    if (!tail) return;
    const index = messages.findIndex(row => row.id === id);
    if (index >= 0) loaded.add(pageStart(index));
  }
  untrack(() => { if (initialId) includeMessage(initialId); });

  export function promptInHistory(page: number, direction: number) {
    const index = promptBeyond(messages, page, direction, inlineReply);
    if (index === undefined) return;
    expandHistory(pageStart(index));
    return transcript?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messages[index].id)}"]`) ?? undefined;
  }

  // Keep the same row under the reader when estimates above it become
  // measured heights. A scrollbar jump can land inside an unloaded page.
  export function expandHistory(start?: number) {
    const viewport = transcript?.closest<HTMLElement>(".transcript");
    if (!viewport || !tail || (start !== undefined && loaded.has(start))) return;
    const position = readingPosition(viewport);
    const page = position.page;
    if (page !== undefined && !position.id) {
      const within = Math.max(0, Math.floor((position.offset ?? 0) / estimatedRowHeight));
      position.id = messages[page + within]?.id;
      position.offset = 0;
    }
    flushSync(() => {
      if (page !== undefined) loaded.add(page);
      if (start === undefined) tail = 0;
      else loaded.add(start);
    });
    restoreReading(viewport, position);
  }

  const recentFrom = $derived(recentToolsStart(messages));
  const avatarRows = $derived.by(() => {
    const rows = new Set<number>();
    let previous: number | undefined;
    function visit(message: TranscriptEntry | StreamPart, index: number) {
      if (message.kind === "user") {
        previous = undefined;
      } else if (message.kind === "assistant" || message.kind === "text") {
        if (previous === undefined || index - previous > 2 || (message.kind === "assistant" && message.replyTo)) rows.add(index);
        previous = index;
      } else if (previous === undefined && (message.kind === "thought" ||
          message.kind === "tool" || (message.kind === "shell" && message.source === "Agent"))) {
        rows.add(index);
        previous = index;
      }
    }
    for (const row of rendered) if (row.message) visit(row.message, row.index);
    streaming.forEach((part, i) => visit(part, messages.length + i));
    return rows;
  });
  const clock = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  let viewer: HTMLDialogElement;
  let transcript = $state<HTMLElement>();
  let review = $state<TranscriptComment>();
  let drafts = $state.raw<ReviewComment[]>([]);
  function startComment(source: TranscriptQuote) {
    drafts = [...drafts, { key: crypto.randomUUID(), source, comment: "" }];
  }
  const byMessage = $derived.by(() => {
    const rows = new Map<string, ReviewComment[]>();
    for (const note of [...comments, ...drafts]) {
      const row = rows.get(note.source.id) ?? [];
      row.push(note);
      rows.set(note.source.id, row);
    }
    return rows;
  });
  const replies = $derived.by(() => {
    const threads = new Map<string, Extract<TranscriptEntry, { kind: "user" | "assistant" }>[]>();
    if (!comments.some(note => note.discussion)) return threads;
    for (const row of messages) {
      if ((row.kind !== "user" && row.kind !== "assistant") || !row.replyTo || byMessage.has(row.id)) continue;
      const entries = threads.get(row.replyTo.id) ?? [];
      entries.push(row);
      threads.set(row.replyTo.id, entries);
    }
    return threads;
  });
  let selected = $state<{ src: string; name: string }>();
  function showImage(src: string, name: string) {
    selected = { src, name };
    viewer.showModal();
  }
</script>

{#snippet replyLink(reply: { id: string; row: string; quote: string })}
  <button class="reply-link" title="Go to comment" onclick={() => {
    const source = comments.find(note => note.key === reply.id)?.source;
    flushSync(() => includeMessage(source?.id ?? reply.row));
    const target = transcript?.querySelector(`[data-discussion="${CSS.escape(reply.id)}"]`) ??
      transcript?.querySelector(`[data-message-id="${CSS.escape(reply.row)}"]`);
    const tool = target?.closest("details");
    if (tool) tool.open = true;
    target?.scrollIntoView({ block: "center" });
  }}>
    ↩ {reply.quote}
  </button>
{/snippet}

{#snippet cards(id: string, index: number, file?: number)}
  {#each byMessage.get(id) ?? [] as note (note.key)}
    {#if file === undefined ? !note.source.diff && (note.source.passage?.block ?? -1) === index :
        note.source.diff?.file === file && note.source.diff.index === index}
      <ReviewCard {note} {githubId} {agentAvatar} {model} {submitting} {discuss} {registerDiscussion} {replyActions}
        replies={replies.get(note.key)} save={value => {
        if (note.comment) updateComment?.(note.key, value);
        else {
          if (value) comment?.(note.source, value);
          drafts = drafts.filter(draft => draft.key !== note.key);
        }
      }} />
    {/if}
  {/each}
{/snippet}

<dialog bind:this={viewer} aria-label="Image preview" onclose={() => selected = undefined}>
  <button class="close" aria-label="Close preview" onclick={() => viewer.close()}>×</button>
  {#if selected}<img src={selected.src} alt={selected.name} />{/if}
</dialog>

{#snippet agentAvatar(source?: string)}
  {@const label = source ? labels.get(source) ?? source : "Polytoken"}
  {@const icons = modelIcons(label)}
  <span class="avatar" aria-hidden="true" title={label}>
    <span class="provider" data-provider={icons.primary}></span>
    {#if icons.badge}
      <span class="route"><span class="provider" data-provider={icons.badge}></span></span>
    {/if}
  </span>
{/snippet}

{#snippet thought(text: string, live: boolean, opening: boolean, durationMs?: number, source?: string, id?: string)}
  <div class="thought" class:opening data-message-id={id}>
    {#if opening}{@render agentAvatar(source ?? model)}{/if}
    {@render thoughtContent(text, live, durationMs, id)}
  </div>
{/snippet}

{#snippet thoughtContent(text: string, live: boolean, durationMs?: number, id?: string)}
  {@const label = live ? "Thinking…" : durationMs === undefined ? "Thought" : `Thought for ${durationMs / 1000}s`}
  {@const summary = live ? "" : text.trim()}
  {#if autoHideThoughts !== "always" && summary && summary.length <= 100 && !/[\r\n]/.test(summary)}
    <div class="inline-thought">
      <span>{label} ·</span>
      <Markdown text={summary} inline />
    </div>
  {:else if text}
    <details use:disclosure={{ id, folds, preferred: autoHideThoughts === "never" || (live && autoHideThoughts === "whenDone") }}>
      <summary>{label}<span class="chevron" aria-hidden="true">›</span></summary>
      <div class="reasoning">{text}</div>
    </details>
  {:else}
    <span title="No reasoning text returned by the provider.">{label}</span>
  {/if}
{/snippet}

{#snippet rewindButton(message: TranscriptEntry)}
  {#if rewind && "rewind" in message && message.rewind}
    {@const label = message.rewind.callId ? "Rewind and re-ask this question" :
      message.kind === "user" ? "Rewind to this prompt" : "Rewind to before this change"}
    <button class="rewind" title={label} aria-label={label} onclick={event => {
      event.preventDefault();
      rewind?.(message.id);
    }}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M2 2v4h4M2 6a6 6 0 1 1 .6 5M8 4.5V8l2.5 1.5"/>
      </svg>
    </button>
  {/if}
{/snippet}

{#snippet copyButton(text: string, kind: "user" | "assistant")}
  {#if text}
    {@const label = kind === "assistant" ? "Copy as Markdown" : "Copy message"}
    <button class="copy" title={label} aria-label={label} onclick={() => copy(text)}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
        <rect x="5.5" y="5.5" width="9" height="9" rx="1" /><path d="M10.5 4V2.5q0-1-1-1h-7q-1 0-1 1v7q0 1 1 1H4" />
      </svg>
    </button>
  {/if}
{/snippet}

{#snippet replyActions(reply: Extract<TranscriptEntry, { kind: "user" | "assistant" }>)}
  {@render copyButton(reply.text, reply.kind)}
  {@render rewindButton(reply)}
{/snippet}

{#snippet renderMessage(message: TranscriptEntry, index: number)}
    {@const timestamp = message.timestamp && Number.isFinite(Date.parse(message.timestamp))
      ? clock.format(Date.parse(message.timestamp)) : undefined}
    {#if message.kind === "thought"}
      {@render thought(message.text, false, avatarRows.has(index), message.durationMs, message.model, message.id)}
    {:else if message.kind === "shell"}
      <div class="shell-row" data-message-id={message.id} class:opening={avatarRows.has(index)}>
        {#if avatarRows.has(index)}{@render agentAvatar(message.model ?? model)}{/if}
        <Terminal run={message} {copy} {folds} {searching} collapsed={transcriptSettings.autoCollapseShell && index < recentFrom &&
          message.source === "Agent" && message.status !== "Running"} />
      </div>
    {:else if message.kind === "tool"}
      {@const hasDiff = !!message.diff}
      <details class="tool" data-message-id={message.id} data-edit-call={message.editCallId}
        use:disclosure={{ id: message.id, folds, preferred: hasDiff && (!transcriptSettings.autoCollapseEdits || index >= recentFrom) }}
        class:failed={message.status === "Failed"}>
        <summary title={timestamp} class:opening={avatarRows.has(index)}>
          {#if avatarRows.has(index)}{@render agentAvatar(message.model ?? model)}{/if}
          <span class="tool-title">{message.title}</span>
          {#if !message.diff}<span class="brief" title={message.brief}>{message.brief ?? ""}</span>{/if}
          {#if message.spawnModel}
            {@const modelInfo = [labels.get(message.spawnModel) ?? message.spawnModel, message.reasoningEffort].filter(Boolean).join(" · ")}
            <span class="spawn-model" title={modelInfo}>{modelInfo}</span>
          {/if}
          {#if message.summary}<span class="tool-status">{message.summary}</span>{/if}
          {#if message.status !== "Completed"}<span class="tool-status">{message.status}</span>{/if}
          <span class="chevron" aria-hidden="true">›</span>
          {@render rewindButton(message)}
        </summary>
        {#if message.diff}
          {@const diff = message.diff}
          {#snippet lineNotes(file: number, index: number)}
            {@render cards(message.id, index, file)}
          {/snippet}
          <Diff {diff} {openFile} notes={byMessage.has(message.id) ? lineNotes : undefined} comment={comment ? (file, index) => {
            const source = diffQuote(diff, file, index);
            if (source) void review?.open({ id: message.id, ...source });
          } : undefined} />
        {:else if folds.get(message.id) || searching}
          <div class="tool-detail">
            {#each message.input as field}
              <div class="field"><span>{field.label}</span><pre>{field.value}</pre></div>
            {/each}
            {#each message.locations as file}
              <button class="location" onclick={() => openFile(file)}>
                {file.path}{file.line ? `:${file.line}` : ""}
              </button>
            {/each}
            {#if message.text}
              <div class="result"><pre>{toolText(message.title, message.text)}</pre></div>
            {/if}
          </div>
        {/if}
      </details>
    {:else if message.kind === "compaction"}
      {@const label = message.agent ? `Context compacted · ${message.agent}` : "Context compacted"}
      {#if message.summary}
        <details class="compaction" data-message-id={message.id} use:disclosure={{ id: message.id, folds, preferred: false }}>
          <summary class="notice" title={timestamp}>{label}<span class="chevron" aria-hidden="true">›</span>{@render rewindButton(message)}</summary>
          <div class="summary"><Markdown text={message.summary} /></div>
        </details>
      {:else}
        <div class="notice" data-message-id={message.id} title={timestamp}>{label}{@render rewindButton(message)}</div>
      {/if}
    {:else if message.kind === "diagnostic"}
      <div class="diagnostic" data-message-id={message.id} class:warning={message.level === "warning"} class:failed={message.level === "error"} role="status">{message.text}</div>
    {:else if message.kind === "failure"}
      <div class="failure" data-message-id={message.id} title={timestamp} role="alert">{message.text}</div>
    {:else if message.kind === "notice"}
      {#if message.detail}
        <details class="interstitial" data-message-id={message.id} use:disclosure={{ id: message.id, folds, preferred: false }}>
          <summary class="notice" class:failed={message.failed} title={timestamp}>
            {message.text}<span class="chevron" aria-hidden="true">›</span>
          </summary>
          <div class="notice-detail">{message.detail}</div>
        </details>
      {:else}
        <div class="notice" data-message-id={message.id} class:failed={message.failed} title={timestamp}>
          {message.text}
          {#if message.model}
            {@const modelInfo = [labels.get(message.model) ?? message.model, message.effort].filter(Boolean).join(" · ")}
            <span class="spawn-model" title={modelInfo}>{modelInfo}</span>
          {/if}
          {@render rewindButton(message)}
        </div>
      {/if}
    {:else}
      {@const text = message.staged?.caption ?? message.text}
      <article class="message" data-message-id={message.id} data-response={message.kind === "assistant" ? "" : undefined}
        class:user={message.kind === "user"} aria-label={message.kind === "user" ? "Your message" : "Agent response"} title={timestamp}>
        {#if message.kind === "user"}
          <UserAvatar {githubId} />
          {@const images = message.promptId ? promptImages?.[message.promptId] : undefined}
          <div class="prompt-text">{#if message.replyTo}{@render replyLink(message.replyTo)}{/if}{text}{#if images?.length || message.staged}
            <div class="attachments">
              {#each images ?? [] as image, index}
                {@const name = `Attachment ${index + 1}`}
                {#if image}
                  <button class="thumbnail" onclick={() => showImage(image, name)}>
                    <img class="prompt-image" src={image} loading="lazy" alt={name} />
                  </button>
                {:else}[Image unavailable]{/if}
              {/each}
              {#each message.staged?.files ?? [] as file, position (`${position}:${file.path}`)}
                {@const preview = previews?.[file.path]}
                <button class:thumbnail={!!preview} title={file.name}
                  use:visible={() => { if (file.image) previewAttachment?.(file.path); }}
                  onclick={() => preview ? showImage(preview, file.name) : openAttachment?.(file.path)}>
                  {#if preview}<img class="prompt-image" src={preview} alt={file.name} />
                  {:else}<span>{file.name}</span>{/if}
                </button>
              {/each}
            </div>
          {/if}</div>
        {:else}
          {#if avatarRows.has(index)}{@render agentAvatar(message.model ?? model)}{:else}<span></span>{/if}
          {#snippet blockNotes(index: number)}
            {@render cards(message.id, index)}
          {/snippet}
          {#if message.replyTo}
            <div>
              {@render replyLink(message.replyTo)}
              <Markdown text={message.text} notes={comment ? blockNotes : undefined} />
            </div>
          {:else}
            <Markdown text={message.text} notes={comment ? blockNotes : undefined} />
          {/if}
        {/if}
        {@render copyButton(text, message.kind)}
        {#if comment && message.kind === "assistant" && text}
          <button class="comment" title="Comment on response" aria-label="Comment on response"
            onmousedown={event => event.preventDefault()} onclick={() => review?.open({ id: message.id, quote: text })}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-linejoin="round" aria-hidden="true">
              <path d="M2 2h12v9H8l-4 3v-3H2zM5 5h6M5 8h4" />
            </svg>
          </button>
        {/if}
        {@render rewindButton(message)}
      </article>
    {/if}
{/snippet}

<div class="messages" bind:this={transcript} aria-label="Transcript">
  {#each rendered as row (row.id)}
    {#if row.message}
      {@render renderMessage(row.message, row.index)}
    {:else}
      <div data-page={row.index} aria-hidden="true" style:height="{pageSize * estimatedRowHeight}px"
        use:visible={() => expandHistory(row.index)}></div>
    {/if}
  {/each}
  {#each streaming as part, index}
    {#if part.kind === "thought"}
      {@render thought(part.text, index === streaming.length - 1, avatarRows.has(messages.length + index))}
    {:else}
      <article class="message" aria-label="Agent response">
        {#if avatarRows.has(messages.length + index)}{@render agentAvatar(model)}{:else}<span></span>{/if}
        <Markdown text={part.text} />
      </article>
    {/if}
  {/each}
</div>

{#if comment && transcript}
  <TranscriptComment bind:this={review} {transcript} {startComment} />
{/if}

<style>
  .diagnostic { margin: 5px 0 5px 24px; font-size: 12px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--vscode-descriptionForeground, #aaa); }
  .diagnostic.warning { color: var(--vscode-editorWarning-foreground, #cca700); }
  .diagnostic.failed { color: var(--vscode-errorForeground, #f48771); }
  .failure { margin: 5px 0 5px 24px; color: var(--vscode-errorForeground, #f48771); overflow-wrap: anywhere; }
  .thought { margin-left: 24px; padding-block: 3px; font-size: 11px; color: var(--vscode-descriptionForeground, #999); }
  .opening { position: relative; }
  .opening > .avatar { position: absolute; left: -24px; top: 2px; margin: 0; }
  .shell-row.opening > .avatar { left: 0; top: 10px; }
  .inline-thought { display: flex; align-items: baseline; gap: 5px; overflow-wrap: anywhere; }
  .inline-thought > span { flex: none; }
  .inline-thought :global(strong) { font-weight: inherit; }
  .thought summary { display: flex; align-items: baseline; gap: 6px; list-style: none; cursor: pointer; }
  .thought summary:hover { color: var(--vscode-foreground); }
  .reasoning { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.5; font-size: 12px; margin-block: 5px; }
  .avatar { position: relative; }
  .route { position: absolute; right: -4px; bottom: -4px; width: 11px; height: 11px; padding: 1px; border-radius: 50%; background: var(--vscode-editor-background, #1e1e1e); color: var(--vscode-foreground); }
  summary.notice { list-style: none; cursor: pointer; }
  summary.notice:hover { color: var(--vscode-foreground); }
  .notice.failed { color: var(--vscode-errorForeground); }
  .notice-detail { white-space: pre-wrap; overflow-wrap: anywhere; padding-bottom: 4px; font-size: 12px; line-height: 1.5; }
  .summary { padding-block: 2px 5px; overflow-wrap: anywhere; line-height: 1.5; }
  .provider { display: block; width: 100%; height: 100%; background: currentColor; mask: url("../media/polytoken.svg") center / contain no-repeat; }
  .provider[data-provider="openai"] { mask-image: url("../media/openai.svg"); }
  .provider[data-provider="anthropic"] { mask-image: url("../media/anthropic.svg"); }
  .provider[data-provider="google"] { mask-image: url("../media/google.svg"); }
  .provider[data-provider="copilot"] { mask-image: url("../media/githubcopilot.svg"); }
  .provider[data-provider="zai"] { mask-image: url("../media/zai.svg"); }
  .provider[data-provider="kimi"] { mask-image: url("../media/kimi.svg"); }
  .provider[data-provider="deepseek"] { mask-image: url("../media/deepseek.svg"); }
  .provider[data-provider="qwen"] { mask-image: url("../media/qwen.svg"); }
  .provider[data-provider="minimax"] { mask-image: url("../media/minimax.svg"); }
  .provider[data-provider="mistral"] { mask-image: url("../media/mistral.svg"); }
  .provider[data-provider="xai"] { mask-image: url("../media/xai.svg"); }
  .provider[data-provider="openrouter"] { mask-image: url("../media/openrouter.svg"); }
  .provider[data-provider="neuralwatt"] { mask-image: url("../media/neuralwatt.png"); }
  .provider[data-provider="opencode"] { mask-image: url("../media/opencode.svg"); }
  .provider[data-provider="chutes"] { mask-image: url("../media/chutes.svg"); }
  .provider[data-provider="groq"] { mask-image: url("../media/groq.svg"); }
  .provider[data-provider="ollama"] { mask-image: url("../media/ollama.svg"); }
  .provider[data-provider="fireworks"] { mask-image: url("../media/fireworks.svg"); }
  .provider[data-provider="together"] { mask-image: url("../media/together.svg"); }
  .prompt-text { white-space: pre-wrap; }
  .attachments { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 4px; white-space: normal; }
  .attachments button, .close { border: 1px solid var(--vscode-panel-border, #8885); border-radius: 5px; background: var(--vscode-editorWidget-background, #8882); color: inherit; padding: 3px 7px; max-width: 100%; font-size: 12px; overflow-wrap: anywhere; }
  .attachments button:hover { border-color: var(--vscode-focusBorder); }
  .attachments .thumbnail { padding: 0; cursor: zoom-in; }
  .thumbnail img { margin: 0; }
  dialog { border: 0; padding: 0; background: transparent; }
  dialog::backdrop { background: #000b; }
  dialog img { display: block; max-width: 90vw; max-height: 90vh; }
  .close { position: absolute; right: 5px; top: 5px; background: #000b; color: white; font-size: 18px; }
  :is(.message, .notice, summary):has(> :is(.copy, .rewind)) { position: relative; padding-right: 26px; }
  .message:has(> .copy + :is(.rewind, .comment)) { padding-right: 48px; }
  .message:has(> :is(.rewind, .comment)) > .copy { right: 22px; }
  :is(.notice, summary) > .rewind { top: calc(50% - 11px); }
  .rewind, .copy, .comment { display: grid; place-items: center; position: absolute; top: 7px; right: 0; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--vscode-descriptionForeground, #aaa); opacity: 0; }
  :is(.message, .notice, summary):hover > :is(.copy, .rewind, .comment), :is(.copy, .rewind, .comment):focus-visible { opacity: 1; }
  :is(.copy, .rewind, .comment):hover { background: var(--vscode-toolbar-hoverBackground, #5555); color: var(--vscode-foreground); }
</style>
