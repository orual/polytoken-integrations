<script lang="ts" module>
  import type { WebviewMessage } from "../src/protocol";
  import type { ReadingPosition } from "./reading";
  declare function acquireVsCodeApi(): {
    postMessage(message: WebviewMessage): void;
    getState(): unknown;
    setState(state: { projectPath: string; sessionId: string; draft: string; savedDrafts: string[];
      recoveryKey?: string; pendingDraft?: string; layout: { index: number; offset: number }[];
      reading?: ReadingPosition; folds: [string, boolean][] }): void;
  };
</script>

<script lang="ts">
  import { onMount, tick } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { readingPosition, restoreReading, savedPosition } from "./reading";
  import { maxAttachmentBytes, maxAttachments, restoreSnapshot, transcriptDefaults, type AttachmentInfo, type HostMessage, type SessionSnapshot, type StreamPreview, type ToolLocation } from "../src/protocol";
  import { previewStream } from "./stream";
  import Transcript from "./Transcript.svelte";
  import UserAvatar from "./UserAvatar.svelte";
  import Navigation from "./Navigation.svelte";
  import { findRanges, revealMatch } from "./transcriptFind";
  import { clientFile, resizeHostImages } from "./imageFiles";
  import Composer from "./Composer.svelte";
  import { commands, settingNames, type Settings } from "../src/commands";
  import Monitor from "./Monitor.svelte";
  import type { Activity } from "../src/monitor";
  import type { FileMatches } from "../src/protocol";
  import type { Pending } from "../src/permissions";
  import type { Excerpt } from "../src/selection";
  import Decision from "./Decision.svelte";
  import Feedback from "./Feedback.svelte";
  import ReviewPreview from "./ReviewPreview.svelte";
  import { configureHighlighting, receiveHighlightResult } from "./highlight";

  const vscode = acquireVsCodeApi();
  const copy = (text: string) => vscode.postMessage({ type: "copyMessage", text });
  const remote = document.body.dataset.remote === "true";
  let clientPicker = $state<HTMLInputElement>();
  let fileSources = $state<HTMLDivElement>();
  configureHighlighting(message => vscode.postMessage(message));
  const narrowWindow = window.matchMedia("(max-width: 700px)");
  let drawer = $state(false);
  let toggle = $state<HTMLButtonElement>();
  let closeButton = $state<HTMLButtonElement>();

  async function showSidebar(open: boolean) {
    drawer = open;
    await tick();
    if (narrowWindow.matches) (open ? closeButton : toggle)?.focus();
  }
  let session = $state.raw<SessionSnapshot | null>(null);
  let sequence: number | undefined;
  let connectionLost = $state<"retrying" | "offline">();
  let report = $state<Extract<HostMessage, { type: "report" }>>();
  let reportResult = $state("");
  let githubId = $state<string>();
  let totals = $state<{ added: number; removed: number }>();
  let diffBase = $state("current");
  let updates = $derived(session?.updates ?? []);
  let showUpdates = $state(false);
  const settingLabels = { model: "Model", facet: "Facet", reasoning: "Reasoning", permission: "Permission monitor" };
  let activity = $state.raw<Activity>({ jobs: [], selectedHandle: null, detail: null, focus: { kind: "parent" } });
  let error = $state("");
  let provider = $state<SessionSnapshot["providerWait"]>();
  let result = $state("");
  let compaction = $state<Extract<HostMessage, { type: "compaction" }>>();
  let settings = $state.raw<Settings>({});
  let matches = $state.raw<FileMatches>();
  const saved = vscode.getState();
  const folds = new SvelteMap<string, boolean>();
  if (saved && typeof saved === "object" && "folds" in saved && Array.isArray(saved.folds)) {
    for (const entry of saved.folds) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "boolean") {
        folds.set(entry[0], entry[1]);
      }
    }
  }
  const initialReading = savedPosition(saved && typeof saved === "object" && "reading" in saved ? saved.reading : undefined);
  let reading = $state.raw(initialReading);
  const restored = saved && typeof saved === "object" && "projectPath" in saved && typeof saved.projectPath === "string"
    && "sessionId" in saved && typeof saved.sessionId === "string"
    ? { projectPath: saved.projectPath, id: saved.sessionId } : undefined;
  const interrupted = saved && typeof saved === "object" && "pendingDraft" in saved && typeof saved.pendingDraft === "string"
    ? saved.pendingDraft : undefined;
  const restoredLayout = saved && typeof saved === "object" && "layout" in saved && Array.isArray(saved.layout)
    ? saved.layout.filter(item => Number.isInteger(item?.index) && Number.isInteger(item?.offset)) : [];
  let layout = $state.raw<{ index: number; offset: number }[]>(restoredLayout);
  let recoveryKey = $state(typeof saved === "object" && saved && "recoveryKey" in saved &&
    typeof saved.recoveryKey === "string" ? saved.recoveryKey : undefined);
  let draft = $state(typeof saved === "object" && saved && "draft" in saved && typeof saved.draft === "string" ? saved.draft : "");
  let shell = $state<"private" | "shared">();
  let runningShell = $state(false);
  const previousDrafts = saved && typeof saved === "object" && "savedDrafts" in saved && Array.isArray(saved.savedDrafts)
    ? saved.savedDrafts.filter(text => typeof text === "string") : [];
  if (interrupted !== undefined) {
    error = "Delivery unknown. Check the transcript and queue before resending.";
    if (interrupted) previousDrafts.push(interrupted);
  }
  let savedDrafts = $state<string[]>(previousDrafts);
  let excerpts = $state.raw<(Excerpt & { id: number })[]>([]);
  let files = $state.raw<AttachmentInfo[]>([]);
  let promptImages = $state.raw<Record<string, string[]>>({});
  let previews = $state<Record<string, string>>({});
  let uploading = $state("");
  let preparing = $state("");

  function previewAttachment(path: string) {
    if (path in previews) return;
    previews[path] = "";
    vscode.postMessage({ type: "previewAttachment", path });
  }
  let withdrawing = $state(false);
  let composer: Composer;
  let preview = $state.raw<Extract<HostMessage, { type: "reviewPreview" }>>();
  let fileNotes = $state.raw<Extract<HostMessage, { type: "fileNotes" }>>({
    type: "fileNotes", count: 0, submitting: false, comments: [],
  });
  const projectPath = $derived((session ?? restored)?.projectPath);
  const sessionId = $derived((session ?? restored)?.id);
  $effect(() => {
    if (projectPath && sessionId) vscode.setState({ projectPath, sessionId,
      draft: shell ? "" : draft, savedDrafts: [...savedDrafts], recoveryKey, layout,
      pendingDraft: sending ? submittedDraft : undefined, folds: [...folds], reading: follow ? undefined : reading });
  });
  let sending = $state(false);
  let submittedDraft = "";
  let stoppingPrompt = $state<string>();
  let streaming = $state.raw<StreamPreview[]>([]);
  let transcriptSettings = $state(transcriptDefaults);
  let firstMessage = $derived(session?.status === "idle" && !session.earlierHistory && !session.messages.length && !streaming.length && !sending && !compaction?.text);
  let loadingHistory = $state(false);
  function loadHistory() {
    if (!session?.earlierHistory || loadingHistory || connectionLost) return;
    historyView?.expandHistory();
    loadingHistory = true;
    vscode.postMessage({ type: "loadHistory" });
  }
  let childStream = $state.raw<StreamPreview[]>([]);
  let answering = $state<string[]>([]);
  let pending = $state.raw<Pending>({ permissions: [], decisions: [], needsTui: false });
  let thread: HTMLElement;
  let transcript: HTMLElement = $state()!;
  let historyView = $state<Transcript>();
  let searching = $state(false);
  let follow = $state(!initialReading);
  let viewportHeight = $state(0);
  let contentHeight = $state(0);
  let scrollTop = $state(0);
  let overflow = $derived(contentHeight - viewportHeight);
  $effect(() => {
    if (contentHeight && viewportHeight && follow) transcript.scrollTop = transcript.scrollHeight;
  });
  let ticks = $derived(Math.min(
    Math.max(2, (session?.messages.length ?? 0) + streaming.length),
    Math.floor(viewportHeight * 0.36 / 9),
  ));
  let currentTick = $derived(overflow > 0
    ? Math.round(Math.min(1, Math.max(0, scrollTop / overflow)) * (ticks - 1)) : 0);
  function jumpToTick(index: number) {
    follow = index === ticks - 1;
    transcript.scrollTop = overflow * index / (ticks - 1);
  }
  function openFile({ path, line }: ToolLocation) {
    vscode.postMessage({ type: "openFile", path, line });
  }

  const statusLabels = { connecting: "Connecting", idle: "Ready", busy: "Working", disconnected: "Disconnected" };
  const clock = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
  const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const todoLabels = { pending: "To do", in_progress: "In progress", done: "Done", blocked: "Blocked" };
  let slashCommand = $derived(/^\/(?:[\w-]+(?:\s|$)|$)/.test(draft.trim()));
  let canSend = $derived(!runningShell && !sending && !uploading && !withdrawing && (shell
    ? !!draft.trim() && (session?.status === "idle" || (session?.status === "busy" && shell === "private"))
    : (!!draft.trim() || !!files.length || !!excerpts.length) &&
      (session?.status === "idle" || (session?.status === "busy" && (session.canQueue || slashCommand)))));

  async function addFiles(incoming: File[]) {
    if (shell || uploading || sending || withdrawing || !incoming.length) return;
    uploading = "Preparing files…";
    try {
      if (incoming.length + files.length > maxAttachments ||
          [...incoming, ...files].reduce((sum, file) => sum + file.size, 0) > maxAttachmentBytes) {
        throw new Error(`Attach up to ${maxAttachments} files totalling at most 20 MiB.`);
      }
      const parts = [];
      for (const file of incoming) {
        uploading = `Preparing ${parts.length + 1}/${incoming.length} · ${file.name}`;
        parts.push(await clientFile(file, () => uploading = `Resizing ${file.name}…`));
      }
      uploading = `Uploading ${parts.length} ${parts.length === 1 ? "file" : "files"}…`;
      vscode.postMessage({ type: "attachFiles", files: parts });
    } catch (reason) {
      uploading = "";
      error = String(reason);
    }
  }

  function editDraft(text: string) {
    if (shell) {
      shell = undefined;
      draft = "";
    }
    if (draft && draft !== text) savedDrafts = [...savedDrafts, draft];
    draft = text;
    void tick().then(() => composer.focusEnd());
  }

  async function send(interrupt = false) {
    const interruptPromptId = interrupt && session?.status === "busy" && !shell && !slashCommand
      ? session.promptId : undefined;
    if (interruptPromptId && !sending && !uploading && !draft.trim() && !files.length && !excerpts.length) {
      cancel();
      return;
    }
    if (!canSend) return;
    if (shell) {
      vscode.postMessage({ type: "shell", command: draft, shared: shell === "shared" });
      runningShell = true;
      error = "";
      follow = true;
      return;
    }
    const ids = composer.fileIds();
    const context = excerpts.map(part => part.id);
    submittedDraft = draft;
    if (!compaction?.active) compaction = undefined;
    draft = "";
    sending = true;
    error = "";
    follow = true;
    result = "";
    try {
      const resized = await resizeHostImages(files.filter(file => ids.includes(file.id)),
        name => preparing = `Resizing ${name}…`);
      if (ids.length && sending) preparing = "Sending attachments…";
      if (sending) vscode.postMessage({ type: "send", content: submittedDraft, context, files: ids, resized, interruptPromptId });
    } catch (reason) {
      editDraft(submittedDraft);
      submittingDone();
      error = `Could not prepare attached image: ${reason}`;
    }
  }

  function submittingDone() {
    preparing = "";
    sending = false;
    submittedDraft = "";
  }

  function cancel() {
    if (session?.status !== "busy" || !session.promptId || stoppingPrompt === session.promptId) return;
    vscode.postMessage({ type: "cancel", promptId: session.promptId });
    stoppingPrompt = session.promptId;
  }

  onMount(() => {
    const parent = previewStream(parts => streaming = parts);
    const child = previewStream(parts => childStream = parts);
    function focusPrompt(event: MouseEvent) {
      if (event.target !== transcript && event.target !== thread &&
          !(event.target instanceof HTMLElement && event.target.matches(".thread-content, .draft, .composer"))) return;
      const prompt = thread.querySelector<HTMLElement>(".prompt-editor");
      if (prompt && event.clientY >= prompt.getBoundingClientRect().top && window.getSelection()?.isCollapsed !== false) {
        composer.focusEnd();
      }
    }
    thread.addEventListener("click", focusPrompt);
    function dragOver(event: DragEvent) {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    }
    function drop(event: DragEvent) {
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      composer.dropAt(event.clientX, event.clientY);
      void addFiles(Array.from(event.dataTransfer.files));
    }
    thread.addEventListener("dragover", dragOver);
    thread.addEventListener("drop", drop);
    function resize() {
      drawer = false;
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat ||
          event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
          document.querySelector("dialog[open], :popover-open")) return;
      if (drawer) {
        event.preventDefault();
        void showSidebar(false);
      } else if (session?.status === "busy" && session.promptId) {
        event.preventDefault();
        cancel();
      }
    }
    function receive({ data: message }: MessageEvent<HostMessage>) {
      if (!message) return;
      if (message.type === "highlightResult") {
        receiveHighlightResult(message);
        return;
      }
      if (message.type === "revealMessage") {
        follow = false;
        void tick().then(async () => {
          historyView?.includeMessage(message.id);
          await tick();
          const row = transcript.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(message.id)}"]`);
          if (!row) return;
          const shell = row.querySelector<HTMLDetailsElement>("details.terminal[data-edit-call]");
          if (shell) shell.open = true;
          for (let parent: HTMLElement | null = row; parent && parent !== transcript; parent = parent.parentElement) {
            if (parent instanceof HTMLDetailsElement) parent.open = true;
          }
          if (message.diffRow) {
            const line = row.querySelector<HTMLElement>(`[data-diff-row="${CSS.escape(message.diffRow)}"]`);
            if (line) {
              line.scrollIntoView({ block: "center" });
              line.animate([{ outline: "2px solid var(--vscode-focusBorder, #007fd4)" }, { outline: "2px solid transparent" }], 2200);
              return;
            }
          }
          const [match] = findRanges(row, message.query);
          if (match) revealMatch(match, transcript);
          else row.scrollIntoView({ block: "center" });
          row.animate([{ backgroundColor: "var(--vscode-editor-findMatchHighlightBackground, #eaad3055)" },
            { backgroundColor: "transparent" }], 2200);
        });
        return;
      }
      if (message.type === "draftRecovery") {
        recoveryKey = message.key;
        return;
      }
      if (message.type === "report") {
        reportResult = "";
        report = message;
        return;
      }
      if (message.type === "reportResult") {
        reportResult = message.message;
        return;
      }
      if (message.type === "shellFinished") {
        if (!runningShell) return;
        runningShell = false;
        draft = "";
        shell = undefined;
        void tick().then(() => composer.focusEnd());
        return;
      }
      if (message.type === "fileMatches") {
        matches = message.matches;
        return;
      }
      if (message.type === "promptImages") {
        promptImages = message.images;
        return;
      }
      if (message.type === "attachmentPreview") {
        previews[message.path] = message.preview ?? "";
        return;
      }
      if (message.type === "attachments") {
        files = message.files;
        uploading = "";
        return;
      }
      if (message.type === "withdrawn") {
        withdrawing = false;
        editDraft(message.content);
        return;
      }
      if (message.type === "recalled") {
        if (message.text !== undefined) editDraft(message.text);
        else composer.focusEnd();
        return;
      }
      if (message.type === "sent") {
        submittingDone();
        return;
      }
      if (message.type === "provider") {
        provider = message.notice;
        return;
      }
      if (message.type === "transcriptSettings") {
        transcriptSettings = message.settings;
        return;
      }
      if (message.type === "showActivity") {
        if (narrowWindow.matches) void showSidebar(true);
        void tick().then(() => document.querySelector(".job-header.expanded")?.scrollIntoView({ block: "nearest" }));
        return;
      }
      if (message.type === "compaction") {
        compaction = message.id && session?.messages.some(item => item.id === `compaction:${message.id}`)
          ? undefined : message;
        return;
      }
      if (message.type === "rewound") {
        compaction = undefined;
        error = result = "";
        parent.clear();
        child.clear();
        stoppingPrompt = undefined;
        submittingDone();
        if (message.text !== undefined) editDraft(message.text);
        return;
      }
      if (message.type === "avatar") {
        githubId = message.githubId;
        return;
      }
      if (message.type === "diffTotals") {
        diffBase = message.base;
        totals = message.totals;
        return;
      }
      if (message.type === "fileNotes") {
        fileNotes = message;
        if (!message.submitting) preview = undefined;
        return;
      }
      if (message.type === "reviewPreview") {
        preview = message;
        return;
      }
      if (message.type === "context") {
        excerpts = message.excerpts;
        return;
      }
      if (message.type === "pending") {
        pending = message.pending;
        answering = answering.filter(id => pending.permissions.some(p => p.id === id) ||
          pending.decisions.some(d => d.interrogative_id === id));
        return;
      }
      if (message.type === "settings") {
        settings = message.settings;
        return;
      }
      if (message.type === "commandResult") {
        result = message.message;
        submittingDone();
        return;
      }
      if (message.type === "stream") {
        if (message.handle && !activity.jobs.some(job => job.handle === activity.selectedHandle && job.subagentHandle === message.handle)) return;
        (message.handle ? child : parent).append(message.group, message.part);
        return;
      }
      if (message.type === "activity") {
        if (message.activity.selectedHandle !== activity.selectedHandle ||
            !message.activity.jobs.some(job => job.handle === activity.selectedHandle && job.status === "running")) {
          child.clear();
        }
        activity = message.activity;
        if (activity.detail?.state === "transcript") child.retire(activity.detail.streamGroup);
        const call = activity.revealEdit;
        if (call) {
          if (narrowWindow.matches) void showSidebar(true);
          void tick().then(() => requestAnimationFrame(() => {
            const edit = document.querySelector<HTMLDetailsElement>(`.monitor [data-edit-call="${CSS.escape(call)}"]`);
            if (!edit) return;
            edit.open = true;
            edit.scrollIntoView({ block: "center" });
            edit.animate([{ backgroundColor: "var(--vscode-editor-findMatchHighlightBackground, #eaad3055)" },
              { backgroundColor: "transparent" }], 2200);
          }));
        }
        return;
      }
      if (message.type === "disconnected") {
        loadingHistory = false;
        connectionLost = message.retrying ? "retrying" : "offline";
        if (session) session = { ...session, status: "disconnected" };
        parent.clear();
        child.clear();
        compaction = undefined;
        provider = undefined;
        pending = { permissions: [], decisions: [], needsTui: false };
        activity = { jobs: [], selectedHandle: null, detail: null, focus: { kind: "parent" } };
        stoppingPrompt = undefined;
        withdrawing = false;
        answering = [];
        return;
      }
      if (message.type === "error") {
        if (message.action === "loadHistory" || message.action === "loadFullHistory") loadingHistory = false;
        error = message.message;
        if (message.action === "shell") runningShell = false;
        if (message.action === "attachFiles" || message.action === "pickFiles") uploading = "";
        if (message.action === "withdraw") withdrawing = false;
        if (sending && message.action === "send") {
          editDraft(submittedDraft);
          submittingDone();
        }
        if (message.action === "cancel") stoppingPrompt = undefined;
        answering = [];
        return;
      }
      if (message.type === "historyLoaded") {
        loadingHistory = false;
        return;
      }
      if (message.type !== "snapshot") return;
      const next = restoreSnapshot(message, session, sequence);
      if (!next) {
        vscode.postMessage({ type: "resync" });
        return;
      }
      sequence = message.sequence;
      if (session?.cwd !== message.session.cwd || session?.sourceControl?.kind !== message.session.sourceControl?.kind) {
        totals = undefined;
      }
      connectionLost = undefined;
      const expanded = !!session?.earlierHistory &&
        (session.messages[0]?.id !== next.messages[0]?.id || !next.earlierHistory);
      const restore = !session ? initialReading : expanded && !follow ? readingPosition(transcript) : undefined;
      if (!next.earlierHistory) loadingHistory = false;
      if (folds.size && !next.earlierHistory && (!session || expanded || next.messages.length < session.messages.length)) {
        const retained = new Set(next.messages.map(row => row.id));
        for (const id of folds.keys()) if (!retained.has(id)) folds.delete(id);
      }
      session = next;
      parent.retire(message.streamGroup);
      if (session.providerWait || session.status === "idle") provider = session.providerWait;
      if (compaction?.id && session.messages.some(item => item.id === `compaction:${compaction?.id}`)) {
        compaction = undefined;
      }
      // A queued prompt can take over without an intervening idle snapshot.
      if (session.status !== "busy" || session.promptId !== stoppingPrompt) stoppingPrompt = undefined;
      if (restore) void tick().then(() => restoreReading(transcript, restore));
      else if (follow) void tick().then(() => { transcript?.scrollTo({ top: transcript.scrollHeight }); });
    }
    window.addEventListener("message", receive);
    narrowWindow.addEventListener("change", resize);
    window.addEventListener("keydown", escape);
    vscode.postMessage({ type: "ready", restoreReading: !!initialReading });
    return () => {
      parent.clear();
      child.clear();
      thread.removeEventListener("click", focusPrompt);
      thread.removeEventListener("dragover", dragOver);
      thread.removeEventListener("drop", drop);
      window.removeEventListener("message", receive);
      narrowWindow.removeEventListener("change", resize);
      window.removeEventListener("keydown", escape);
    };
  });
</script>

<svelte:head><title>Polytoken conversation</title></svelte:head>

{#snippet updateTime(timestamp?: string)}
  {#if timestamp && Number.isFinite(Date.parse(timestamp))}
    {@const date = new Date(timestamp)}
    <time datetime={timestamp} title={fullDate.format(date)}>{clock.format(date)}</time>
  {/if}
{/snippet}

{#if report}
  <Feedback initial={report} result={reportResult} disconnected={!!connectionLost}
    close={() => report = undefined}
    share={(action, text) => {
      reportResult = "";
      vscode.postMessage({ type: "shareReport", action, text });
    }} />
{/if}

<div class="app" inert={!!report}>
  <header class="topbar">
    <h1 title={session?.id}>{session?.title || "Polytoken"}</h1>
    {#if session?.plan}
      <button class="terminal-button" onclick={() => vscode.postMessage({ type: "openPlan" })}>Open plan</button>
    {/if}
    <button class="terminal-button" onclick={() => vscode.postMessage({ type: "openTui" })} disabled={!session} title="Open in terminal">Open TUI ↗</button>
    <button bind:this={toggle} class="terminal-button drawer-toggle" aria-controls="session-context" aria-expanded={drawer}
      onclick={() => showSidebar(!drawer)}>Activity</button>
  </header>

  {#if session?.goal || updates.length}
    <div class="status-log">
      {#if session?.goal}
        {@const goal = session.goal}
        <div class="goal" class:blocked={goal.lifecycle === "blocked"}>
          <strong>Goal · {goal.lifecycle}</strong>
          <span>{goal.summary}{#if goal.reason} · {goal.reason}{/if}</span>
          {#if goal.path}
            {@const path = goal.path}
            <button class="terminal-button" title={path} onclick={() => openFile({ path })}>Open goal</button>
          {/if}
        </div>
      {/if}
      {#if updates.length}
        {@const latest = updates[updates.length - 1]}
        <button class="status" aria-expanded={showUpdates} onclick={() => showUpdates = !showUpdates}>
          <span class="latest" aria-live="polite">{latest.text}</span>
          {@render updateTime(latest.timestamp)}
          <svg class="status-arrow" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.3" />
          </svg>
        </button>
        {#if showUpdates && updates.length > 1}
          <ol aria-label="Previous status updates">
            {#each updates.slice(0, -1).reverse() as update}
              <li><span>{update.text}</span>{@render updateTime(update.timestamp)}</li>
            {/each}
          </ol>
        {/if}
      {/if}
    </div>
  {/if}

  <div class="workspace">
    <main class="conversation" aria-label="Conversation" inert={drawer}>
      <div class="thread" bind:this={thread} class:welcome={firstMessage}>
        <div class="history-viewport" class:separated={!follow && overflow > 0}>
        <div class="transcript" bind:this={transcript} bind:clientHeight={viewportHeight} onscroll={() => {
          scrollTop = transcript.scrollTop;
          follow = transcript.scrollHeight - scrollTop - transcript.clientHeight <= 2;
          if (!follow && session) {
            const position = readingPosition(transcript);
            if (position.page !== undefined) historyView?.expandHistory(position.page);
            reading = position.page === undefined ? position : readingPosition(transcript);
          }
        }}>
          <div class="thread-content" bind:clientHeight={contentHeight}>
          {#if !session}
            <div class="empty"><div class="empty-icon" aria-hidden="true"></div><h2>{connectionLost === "offline" ? "Session disconnected" : "Connecting to session…"}</h2></div>
          {:else if firstMessage}
            <div class="empty"><div class="empty-icon" aria-hidden="true"></div><h2>What are we working on?</h2></div>
          {:else}
            {@const revision = session.historyRevision}
            {#if session.earlierHistory}
              <button class="terminal-button" disabled={loadingHistory || !!connectionLost}
                onclick={loadHistory}>{loadingHistory ? "Loading earlier messages…" : "Load earlier messages"}</button>
            {/if}
            <Transcript bind:this={historyView} paged={!searching} initialId={reading?.id}
              messages={session.messages} {streaming} {openFile} {githubId} {transcriptSettings} {promptImages} {searching} {folds}
              {previews} {previewAttachment} openAttachment={path => vscode.postMessage({ type: "openAttachment", path })}
              {copy}
              comment={(source, comment) => vscode.postMessage({ type: "commentTranscript", source, comment })}
              comments={fileNotes.comments} submitting={fileNotes.submitting}
              discuss={action => vscode.postMessage(action)}
              updateComment={(key, comment) => vscode.postMessage({ type: "updateComment", key, comment })}
              rewind={session.status === "idle" && revision && !sending
                ? messageId => vscode.postMessage({ type: "rewind", messageId, revision }) : undefined}
              model={session.model ?? settings.model?.value} models={settings.model?.options} />
            {#if compaction?.text}
              <div class="notice" role="status">{compaction.text}
                {#if compaction.active && compaction.id}
                  {@const id = compaction.id}
                  <button class="terminal-button" onclick={() => vscode.postMessage({ type: "cancelCompaction", id })}>Cancel compaction</button>
                {/if}
              </div>
            {/if}
          {/if}
          {#if provider}
            <div class="provider-notice" class:error={provider.level === "error"} role="status">
              <span>{provider.text}</span>
              <button class="icon-button" aria-label="Dismiss provider notice" onclick={() => provider = undefined}>×</button>
            </div>
          {/if}
          {#if session?.queue && !connectionLost}
            {@const queue = session.queue}
            <section class="queue" aria-label="Queued messages">
              {#each queue.items as item, index (item.id)}
                <article class="message user queued-item">
                  <UserAvatar {githubId} />
                  <div class="queued-text">{item.preview}{#if item.images}<span class="image-count">▧ {item.images}</span>{/if}</div>
                  <div class="queue-actions">
                    <span>Queued</span>
                    {#if index === queue.items.length - 1}
                      <button class="terminal-button" disabled={!!shell || !queue.canWithdraw || sending || !!uploading || withdrawing || !!files.length || !!excerpts.length}
                        title="Edit the newest queued message in the composer"
                        onclick={() => { withdrawing = true; vscode.postMessage({ type: "withdraw", revision: queue.revision, newest: item.id }); }}>
                        {withdrawing ? "Loading…" : "Edit"}
                      </button>
                    {/if}
                  </div>
                </article>
              {/each}
            </section>
          {/if}
          </div>
        </div>
        {#if session && !firstMessage && transcript}
          <Navigation viewport={transcript} bind:visible={searching} away={!follow && overflow > 0} pause={() => follow = false}
            expandHistory={() => {
              historyView?.expandHistory();
              if (session?.earlierHistory && !connectionLost) {
                loadingHistory = true;
                vscode.postMessage({ type: "loadFullHistory" });
              }
            }}
            promptInHistory={(page, direction) => historyView?.promptInHistory(page, direction)}
            bottom={() => { follow = true; transcript.scrollTop = transcript.scrollHeight; }} />
        {/if}
        {#if session && session.messages.length && overflow > 0 && ticks >= 2}
          <div class="position">
            {#each Array(ticks) as _, index}
              <span aria-hidden="true" class:current={index === currentTick}></span>
            {/each}
            <input type="range" aria-label="Thread position" min="0" max={ticks - 1} value={currentTick}
              aria-valuetext={`${Math.round(100 * currentTick / (ticks - 1))}%`}
              oninput={event => jumpToTick(event.currentTarget.valueAsNumber)} />
          </div>
        {/if}
        </div>
        <div class="draft">
          <Composer bind:this={composer} bind:draft bind:shell {send} {commands} {settings} {githubId} inline={!!session && !firstMessage}
            allowShell={!sending && !uploading && !files.length && !excerpts.length}
            messages={session?.messages ?? []} searchHistory={() => vscode.postMessage({ type: "promptHistory" })}
            {matches} catalogue={session ?? undefined}
            searchFiles={query => vscode.postMessage({ type: "searchFiles", query })}
            {files} sessionId={session?.id} {addFiles} {restoredLayout} saveLayout={positions => layout = positions}
            removeFile={id => vscode.postMessage({ type: "removeFile", id })}
            disabled={!session || session.status === "disconnected" || withdrawing || runningShell} />
          {#if fileNotes.count}
            <button class="send-notes" disabled={!session || session.status === "disconnected" || fileNotes.submitting}
              title="Preview and send pending notes"
              onclick={() => vscode.postMessage({ type: "sendNotes" })}>
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor">
                <path d="M2 2h12v9H8l-4 3v-3H2zM5 5h6M5 8h4"/>
              </svg>
              Send {fileNotes.count} {fileNotes.count === 1 ? "note" : "notes"}
            </button>
          {/if}
        </div>
      </div>

      <div class="input-area">
        <div class="notices">
        {#if connectionLost === "offline"}
          <div class="error" role="alert">
            <span>Disconnected. Resume session restarts the daemon if it stopped.</span>
            <button class="terminal-button" onclick={() => vscode.postMessage({ type: "reconnect" })}>Retry</button>
            <button class="terminal-button" onclick={() => vscode.postMessage({ type: "resume" })}>Resume session</button>
          </div>
        {/if}
        {#if session?.blocked}<div class="error" role="alert">{session.blocked}</div>{/if}
        {#if session?.interruptedQueue?.length && !connectionLost}
          <div role="status">Daemon restarted. Check the transcript before resending.</div>
          <div class="saved-drafts">
            {#each session.interruptedQueue as item (item.id)}
              <button class="terminal-button" disabled={!!shell || sending || withdrawing || !!uploading || !!files.length || !!excerpts.length}
                onclick={() => vscode.postMessage({ type: "restoreQueued", id: item.id })}>Restore draft · {item.preview}</button>
              <button class="icon-button" aria-label="Dismiss queued draft"
                onclick={() => vscode.postMessage({ type: "dismissQueued", id: item.id })}>×</button>
            {/each}
          </div>
        {/if}
        {#if savedDrafts.length}
          <div class="saved-drafts">
            {#each savedDrafts as text, index}
              <button class="terminal-button" title={text} onclick={() => {
                savedDrafts.splice(index, 1);
                editDraft(text);
              }}>Restore draft · {text.slice(0, 48)}</button>
              <button class="icon-button" aria-label="Dismiss saved draft" onclick={() => savedDrafts.splice(index, 1)}>×</button>
            {/each}
          </div>
        {/if}
        {#if uploading || preparing}<div class="transfer" role="status"><progress></progress>{uploading || preparing}</div>{/if}
        {#if result}<div class="command-result" role="status"><span>{result}</span><button class="icon-button" aria-label="Dismiss result" onclick={() => result = ""}>×</button></div>{/if}
        {#if pending.needsTui}<p role="alert">Polytoken needs your input. Open the TUI to respond.</p>{/if}
        {#if error}<div class="error" role="alert"><span>{error}</span><button class="icon-button" aria-label="Dismiss error" onclick={() => error = ""}>×</button></div>{/if}
        {#each pending.decisions as request (request.interrogative_id)}
          {@const id = request.interrogative_id}
          <Decision {request} annotations={pending.annotations?.[id]} edited={pending.edited?.includes(id)}
            busy={answering.includes(id) || session?.status === "disconnected"}
            openPlan={() => vscode.postMessage({ type: "openPlan", requestId: id })}
            onanswer={answer => {
              if (answering.includes(id)) return;
              try {
                vscode.postMessage({ type: "answer", id, answer: $state.snapshot(answer) });
                answering = [...answering, id];
              } catch (reason) {
                error = `Could not send answer: ${reason}`;
              }
            }} />
        {/each}
        {#each pending.permissions as permission (permission.id)}
          <div class="permission" role="group" aria-label="Permission request">
            <strong>{permission.question}</strong>
            {#if permission.explanation}<p>{permission.explanation}</p>{/if}
            {#if permission.risk || permission.permissiveness}
              <div class="assessment">
                {#if permission.risk}<span>Risk: {permission.risk}</span>{/if}
                {#if permission.permissiveness}<span>User permissiveness: {permission.permissiveness}</span>{/if}
              </div>
            {/if}
            {#if permission.details}<pre>{permission.details}</pre>{/if}
            <div class="permission-actions">
              {#if answering.includes(permission.id)}<span role="status">Sending decision…</span>{/if}
              <button disabled={answering.includes(permission.id)} onclick={() => { answering = [...answering, permission.id]; vscode.postMessage({ type: "permission", id: permission.id, granted: false }); }}>Deny</button>
              <button class="send" disabled={answering.includes(permission.id)} onclick={() => { answering = [...answering, permission.id]; vscode.postMessage({ type: "permission", id: permission.id, granted: true }); }}>Allow once</button>
            </div>
          </div>
        {/each}
        </div>
        {#if excerpts.length}
          <div class="excerpts" aria-label="Attached selections">
            {#each excerpts as part (part.id)}
              <div class="excerpt">
                <details>
                  <summary title={part.path}>{part.path.split("/").at(-1)}:{part.startLine}–{part.endLine}{part.dirty ? " · unsaved" : ""}</summary>
                  <pre>{part.text}</pre>
                </details>
                <button class="icon-button" disabled={sending} aria-label={`Remove selection from ${part.path}`}
                  onclick={() => vscode.postMessage({ type: "removeContext", id: part.id })}>×</button>
              </div>
            {/each}
          </div>
        {/if}
        {#if preview}
          {@const batch = preview}
          <ReviewPreview payload={batch.payload} title={session?.title || session?.id || "This session"}
            disabled={session?.status === "disconnected"} finish={send => {
              vscode.postMessage({ type: "confirmReview", id: batch.id, send });
              preview = undefined;
            }} />
        {/if}
      </div>
    </main>
    {@render sidebar()}
  </div>

  <footer class="composer-footer" inert={drawer}>
          <button class="state" title="Inspect session" class:busy={session?.status === "busy"} class:offline={session?.status === "disconnected"}
            disabled={!session && !connectionLost} onclick={() => vscode.postMessage({ type: "inspectSession" })}>
            <span class="status-dot"></span><span role="status">{connectionLost === "retrying" ? "Reconnecting…" : connectionLost ? "Disconnected" : session ? statusLabels[session.status] : "Connecting"}</span>
          </button>
          {#if session?.autoHandoffActive}
            <span class="auto-handoff" title="Plan handoffs skip review. Use /auto-handoff off to disable.">Auto-handoff</span>
          {/if}
          {#if session?.notificationCount && !connectionLost}
            <span title="Background notifications queued for the agent">
              {session.notificationCount} {session.notificationCount === 1 ? "notification" : "notifications"}
            </span>
          {/if}
          {#if session?.cwd}
            <div class="repo">
              <button class="cwd" title={`Show main agent in Explorer: ${session.cwd}`}
                onclick={() => vscode.postMessage({ type: "revealAgent", handle: null })}><bdi>{session.cwd}</bdi></button>
              {#if session.sourceControl}
                {@const scm = session.sourceControl}
                <span class="branch" title={`${scm.kind}: ${scm.label}${scm.dirty ? " · uncommitted changes" : ""}`}>
                  {scm.kind}: <bdi>{scm.label}</bdi>{scm.dirty ? "*" : ""}
                </span>
                {#if scm.ahead}<span>↑{scm.ahead}</span>{/if}
                {#if scm.behind}<span>↓{scm.behind}</span>{/if}
                {#if totals}
                  <span class="totals" title={diffBase !== "current" ? `Changes vs ${diffBase}` : scm.kind === "jj" ? "Current jj change" : "Tracked changes vs HEAD"}>
                    <span>+{totals.added}</span> <span>−{totals.removed}</span>
                  </span>
                {:else if diffBase !== "current"}
                  <span title={`Cannot compare with ${diffBase}. Check polytoken.diffBase.`}>Diff unavailable</span>
                {/if}
              {/if}
            </div>
          {/if}
          {#if session?.usage}
            {@const usage = session.usage}
            {@const remaining = Math.max(0, usage.limit - usage.used)}
            <span class="usage" title={`${remaining.toLocaleString()} tokens left · ${usage.used.toLocaleString()} / ${usage.limit.toLocaleString()} used${usage.estimated ? " (estimated)" : ""}`}>
              {usage.estimated ? "≈" : ""}{Math.round(100 * remaining / usage.limit)}% context left
            </span>
          {/if}
          <div class="settings">
            {#each settingNames as name}
              {@const setting = settings[name]}
              {#if setting}
                {@const current = setting.options.find(option => option.value === setting.value)}
                <div class="setting" class:model={name === "model"}>
                <select value={setting.value} aria-label={settingLabels[name]}
                  title={`${settingLabels[name]}: ${current?.label ?? setting.value}`}
                  disabled={!session || session.status === "disconnected"}
                  onchange={event => {
                    const value = event.currentTarget.value;
                    event.currentTarget.value = setting.value;
                    vscode.postMessage({ type: "setting", name, value });
                  }}>
                  {#if !current}
                    <option value={setting.value}>{setting.value || settingLabels[name]}</option>
                  {/if}
                  {#each setting.options as option}
                    <option value={option.value}>{option.label}</option>
                  {/each}
                </select>
                </div>
              {/if}
            {/each}
          </div>
          <button class="attach" title="Attach files" aria-label="Attach files"
            disabled={!!shell || !session || session.status === "disconnected" || sending || !!uploading || withdrawing}
            popovertarget={remote ? "file-sources" : undefined}
            onclick={remote ? undefined : () => vscode.postMessage({ type: "pickFiles" })}></button>
          {#if remote}
            <div id="file-sources" bind:this={fileSources} popover="auto" aria-label="Attach files">
              <button onclick={() => { fileSources?.hidePopover(); clientPicker?.click(); }}>This device…</button>
              <button onclick={() => { fileSources?.hidePopover(); vscode.postMessage({ type: "pickFiles" }); }}>Workspace host…</button>
            </div>
            <input hidden multiple type="file" bind:this={clientPicker} onchange={event => {
              const selected = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              void addFiles(selected);
            }} />
          {/if}
          {#if session?.status === "busy"}
            {@const cancelling = !!stoppingPrompt && stoppingPrompt === session.promptId}
            <button class="cancel" onclick={cancel} title="Stop current turn (Escape)" aria-keyshortcuts="Escape"
              disabled={cancelling || !session.promptId}>{cancelling ? "Stopping…" : "■ Stop"}</button>
          {/if}
          <button class="send-prompt" onclick={() => send()} disabled={!canSend}
            title={session?.status === "busy" && !slashCommand && !shell ? "Enter to queue · Ctrl+Enter to send and interrupt" : undefined}
          >{runningShell ? "Running…" : shell === "shared" ? "Run and share" : shell ? "Run privately" : session?.status === "busy" && !slashCommand ? "Queue" : "Send"} ↑</button>
  </footer>
</div>

{#snippet sidebar()}
    {#if drawer}
      <button class="backdrop" aria-label="Dismiss activity" tabindex="-1" onclick={() => showSidebar(false)}></button>
    {/if}
    <aside id="session-context" class="sidebar" class:inspecting={activity.selectedHandle !== null}
      class:drawer aria-label="Session context">
      <button class="terminal-button close-drawer" bind:this={closeButton} onclick={() => showSidebar(false)}>Close</button>
      {#each session?.unavailable ?? [] as item}
        <div class="notice">{item}</div>
      {/each}
      <section class="context-section pins">
        <div class="section-heading"><h2>Flagged files</h2><span class="count">{session?.flags.length ?? 0}</span></div>
        {#if session?.flags.length}
          <ul class="file-list">
            {#each session.flags as flag (flag.path)}
              <li><button class="file" onclick={() => openFile(flag)} title={flag.path}><span class="file-path"><bdi>{flag.path}</bdi></span><span class="file-mode">{flag.mode}</span></button></li>
            {/each}
          </ul>
        {/if}
      </section>
      <Monitor {...activity} {childStream} {openFile} {copy} {transcriptSettings} models={settings.model?.options}
        onstop={handle => vscode.postMessage({ type: "stopJob", handle })}
        onvisible={handles => vscode.postMessage({ type: "visibleJobs", handles })}
        revealAgent={handle => vscode.postMessage({ type: "revealAgent", handle })}
        oninspect={handle => vscode.postMessage({ type: "inspect", handle })} />
      <section class="context-section">
        <div class="section-heading">
          <h2>Todos</h2>
          {#if session?.todos.length}
            <span class="count">{session.todos.filter(todo => todo.status !== "done").length}/{session.todos.length} remaining</span>
          {/if}
        </div>
        {#if session?.todos.length}
          <ul class="todo-list">
            {#each session.todos as todo (todo.id)}
              <li class="todo" title={todoLabels[todo.status]}>
                <span class="todo-indicator" data-status={todo.status} aria-label={todoLabels[todo.status]} role="img"></span>
                {#if todo.description}
                  <details>
                    <summary class="todo-title">{todo.title}<span class="chevron" aria-hidden="true">›</span></summary>
                    <p>{todo.description}</p>
                  </details>
                {:else}<span class="todo-title">{todo.title}</span>{/if}
                {#if session.status === "idle"}
                  <button class="icon-button delete-todo" title="Delete todo" aria-label={`Delete todo: ${todo.title}`}
                    onclick={() => vscode.postMessage({ type: "deleteTodo", id: todo.id })}>
                    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" stroke="currentColor" stroke-linecap="round">
                      <path d="M3 3l6 6M9 3L3 9" />
                    </svg>
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    </aside>
{/snippet}

<style>
  .auto-handoff { color: var(--vscode-editorWarning-foreground, #cca700); }
  .queue { margin-top: 6px; color: var(--vscode-descriptionForeground); container-type: inline-size; }
  .queued-item { grid-template-columns: 16px minmax(0, 1fr) auto; line-height: 1.55; padding-block: 7px; }
  .queued-text { white-space: pre-wrap; font-style: italic; }
  .image-count { margin-inline-start: 4px; font-style: normal; }
  .queue-actions { display: flex; align-items: center; align-self: start; gap: 8px; font-size: 11px; min-height: 21px; }
  @container (max-width: 410px) {
    .queue-actions { grid-column: 2; }
    .queued-item { grid-template-columns: 16px minmax(0, 1fr); row-gap: 2px; }
  }
  .attach { background: currentColor; color: inherit; width: 18px; height: 20px; border: 0; mask: url("../media/codicons/attach.svg") center / 16px no-repeat; }
  .attach:hover { color: var(--vscode-foreground); }
  .transfer { font-size: 12px; color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; padding: 4px; }
  .transfer progress { width: 48px; height: 5px; margin-right: 8px; vertical-align: middle; accent-color: var(--vscode-progressBar-background); }
  #file-sources { margin: 0; inset: auto 12px 36px auto; padding: 4px; border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border, #555)); border-radius: 5px; color: var(--vscode-menu-foreground, inherit); background: var(--vscode-menu-background, var(--vscode-editorWidget-background, #252526)); box-shadow: 0 3px 12px var(--vscode-widget-shadow, #0005); }
  #file-sources button { display: block; width: 100%; border: none; border-radius: 3px; padding: 5px 12px; text-align: left; color: inherit; background: transparent; font-size: 12px; }
  #file-sources button:is(:hover, :focus-visible) { color: var(--vscode-menu-selectionForeground, white); background: var(--vscode-menu-selectionBackground, #094771); }
  .provider-notice { display: flex; align-items: center; justify-content: space-between; gap: 6px; overflow-wrap: anywhere; margin: 5px 0 5px 24px; font-size: 12px; }
  .provider-notice:not(.error) { color: var(--vscode-editorWarning-foreground, #cca700); }
  .saved-drafts { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; }
  .saved-drafts .terminal-button { text-align: left; overflow: hidden; text-overflow: ellipsis; }
  .send-notes {
    display: flex; align-items: center; gap: 6px; padding: 3px 4px; margin: 3px 0 0 20px;
    color: var(--vscode-descriptionForeground, #aaa); background: transparent; border: 0; font-size: 12px;
  }
  .send-notes:hover { color: var(--vscode-foreground, #ddd); background: var(--vscode-toolbar-hoverBackground, #8882); }
  .excerpts { display: flex; flex-wrap: wrap; gap: 4px; max-height: 20vh; overflow: auto; margin-bottom: 4px; }
  .excerpt { max-width: 100%; display: flex; align-items: start; gap: 3px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); border-radius: 5px; padding-inline: 6px; }
  .excerpt summary { cursor: pointer; font-size: 11px; line-height: 22px; overflow-wrap: anywhere; }
  .excerpt pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 11px var(--vscode-editor-font-family, monospace); }
  .excerpt details { min-width: 0; }
  .permission { padding: 8px 10px; background: var(--vscode-editorWidget-background); overflow-wrap: anywhere; }
  .permission p { margin: 5px 0; }
  .assessment { display: flex; gap: 12px; font-size: 11px; color: var(--vscode-descriptionForeground); }
  .permission pre { margin: 5px 0; white-space: pre-wrap; font: 12px var(--vscode-editor-font-family, monospace); }
  .permission-actions { position: sticky; bottom: 0; align-items: center; padding: 4px 0; background: var(--vscode-editorWidget-background); }
</style>
