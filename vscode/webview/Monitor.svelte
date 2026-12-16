<script lang="ts">
  import type { Activity, MonitorJob } from "../src/monitor";
  import type { AutoHideThoughts, StreamPart, ToolLocation } from "../src/protocol";
  import Transcript from "./Transcript.svelte";
  import Changes from "./Changes.svelte";
  import { tick } from "svelte";

  let { jobs, selectedHandle, detail, oninspect, childStream, openFile, revealAgent, onvisible, models, autoHideThoughts }: Activity & {
    autoHideThoughts: AutoHideThoughts;
    models?: { value: string; label: string }[];
    onvisible: (handles: string[]) => void;
    revealAgent: (handle: string) => void;
    childStream: StreamPart[];
    oninspect: (handle: string | null) => void;
    openFile: (file: ToolLocation) => void;
  } = $props();

  const visible = new Set<string>();
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const handle = (entry.target as HTMLElement).dataset.handle!;
      if (entry.isIntersecting) visible.add(handle);
      else visible.delete(handle);
    }
    onvisible([...visible]);
  });

  function observeJob(node: HTMLElement) {
    if (!node.dataset.handle) return;
    observer.observe(node);
    return { destroy() {
      observer.unobserve(node);
      if (visible.delete(node.dataset.handle!)) onvisible([...visible]);
    } };
  }

  function followTail(node: HTMLElement) {
    let pinned = true;
    function onScroll() {
      pinned = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
    }
    const observer = new MutationObserver(() => {
      if (pinned) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node, { characterData: true, childList: true, subtree: true });
    node.addEventListener("scroll", onScroll);
    void tick().then(() => { node.scrollTop = node.scrollHeight; });
    return { destroy() { observer.disconnect(); node.removeEventListener("scroll", onScroll); } };
  }

  function orderedJobs(items: MonitorJob[]): { job: MonitorJob; depth: number }[] {
    const byAgent = new Map(items.filter((job) => job.subagentHandle).map((job) => [job.subagentHandle, job]));
    const children = new Map<string, MonitorJob[]>();
    const roots: MonitorJob[] = [];
    for (const job of items) {
      const parent = job.parentHandle && byAgent.get(job.parentHandle);
      if (parent && parent !== job) {
        const siblings = children.get(parent.handle) ?? [];
        siblings.push(job);
        children.set(parent.handle, siblings);
      } else roots.push(job);
    }
    const result: { job: MonitorJob; depth: number }[] = [];
    const seen = new Set<string>();
    function visit(job: MonitorJob, depth: number) {
      if (seen.has(job.handle)) return;
      seen.add(job.handle);
      result.push({ job, depth });
      for (const child of children.get(job.handle) ?? []) visit(child, depth + 1);
    }
    for (const job of roots) visit(job, 0);
    for (const job of items) visit(job, 0);
    return result;
  }

  function statusText(job: MonitorJob): string {
    if (job.status === "completed" && job.exitCode !== undefined && job.exitCode !== 0) return `Exit ${job.exitCode}`;
    return job.status.replaceAll("_", " ");
  }

  function statusClass(job: MonitorJob): string {
    if (job.status === "failed" || (job.status === "completed" && job.exitCode !== undefined && job.exitCode !== 0)) return "failed";
    if (job.status === "running") return "running";
    if (job.status === "completed") return "completed";
    return "other";
  }

  const retention = 60_000;
  let ordered = $derived(orderedJobs(jobs));
  let now = $state(Date.now());
  let archived = $derived(new Set(jobs.filter(job => job.endedAt !== undefined &&
    ["completed", "cancelled", "history"].includes(job.status) &&
    job.endedAt + retention <= now).map(job => job.handle)));
  let recent = $derived(ordered.filter(({ job }) => !archived.has(job.handle)));
  let finished = $derived(ordered.filter(({ job }) => archived.has(job.handle)));
  let historyOpen = $state(false);
  $effect(() => {
    if (selectedHandle && archived.has(selectedHandle)) historyOpen = true;
  });
  $effect(() => {
    const next = jobs.reduce((next, job) => {
      const deadline = (job.endedAt ?? 0) + retention;
      return deadline > now ? Math.min(next, deadline) : next;
    }, Infinity);
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => now = Date.now(), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  });
  let activeDetail = $derived(detail?.handle === selectedHandle ? detail : null);
</script>

<section class="monitor" aria-label="Job monitor">
  <div class="section-heading monitor-heading">
    <h2>Activity</h2>
  </div>

  {#snippet inspector(selected: MonitorJob)}
    <div class="detail">
      {#if selected.error}<div class="error" role="alert">{selected.error}</div>{/if}
      <div class="detail-content">
        {#if !activeDetail || activeDetail.state === "loading"}
          <div class="empty">Loading details…</div>
        {:else if activeDetail.state === "error"}
          <div class="error" role="alert">{activeDetail.message}</div>
        {:else if activeDetail.state === "output"}
          {#if activeDetail.stdout !== undefined}<div class="channel"><div>STDOUT</div><pre use:followTail>{activeDetail.stdout || "(empty)"}</pre></div>{/if}
          {#if activeDetail.stderr !== undefined}<div class="channel"><div>STDERR</div><pre use:followTail>{activeDetail.stderr || "(empty)"}</pre></div>{/if}
          {#if activeDetail.stdout === undefined && activeDetail.stderr === undefined}<div class="empty">No output available.</div>{/if}
        {:else}
          <Changes changes={activeDetail.changes} {openFile} />
          <div class="child-log" use:followTail>
            <Transcript messages={activeDetail.messages} streaming={childStream} {openFile} model={selected.model} {models} {autoHideThoughts} />
          </div>
        {/if}
      </div>
    </div>
  {/snippet}

  {#snippet rows(items: { job: MonitorJob; depth: number }[])}
      {#each items as { job, depth } (job.handle)}
        {@const expanded = selectedHandle === job.handle}
        {@const canReveal = expanded && job.subagentHandle && job.location && activeDetail?.state === "transcript"}
        <div class="job-header" class:expanded style:--depth={Math.min(depth, 4)}
          data-handle={job.subagentHandle ? job.handle : undefined} use:observeJob>
        <button class="job" aria-expanded={expanded}
          onclick={() => oninspect(expanded ? null : job.handle)}>
          <span class="job-body">
            <span class="job-top">
              <span class="job-title" title={job.title}>{job.title}</span>
              <span class:running={statusClass(job) === "running"} class:failed={statusClass(job) === "failed"} class:completed={statusClass(job) === "completed"} class="badge">{statusText(job)}</span>
              <span class="chevron" aria-hidden="true">›</span>
            </span>
            {#if !expanded && job.edits && (job.edits.added || job.edits.removed)}
              <span class="job-location">
                <span class="job-meta" title={job.location}>{job.location ?? ""}</span>
                <span class="totals" title={job.diffBase ? `Workspace since fork from ${job.diffBase}` : "Recorded agent edits"}><span>+{job.edits.added}</span> <span>−{job.edits.removed}</span></span>
              </span>
            {:else if job.location && !canReveal}
              <span class="job-meta" title={job.location}>{job.location}</span>
            {/if}
            {#if job.currentTool}<span class="job-meta"><span class="now">NOW</span> {job.currentTool.name}{#if job.currentTool.brief} · {job.currentTool.brief}{/if}</span>{/if}
            {#if job.progress && !expanded}<span class="job-meta" title={job.progress}>{job.progress}</span>{/if}
          </span>
        </button>
        {#if canReveal}
          <button class="reveal" title={`Show in Explorer: ${job.location}`} aria-label={`Show in Explorer: ${job.location}`} onclick={() => revealAgent(job.handle)}>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-linejoin="round">
              <path d="M1.5 13.5v-11h5l2 2h6v2M1.5 13.5l2-7h12l-2 7z" />
            </svg>
            <span><bdi>{job.location}</bdi></span>
          </button>
        {/if}
        </div>
        {#if expanded}{@render inspector(job)}{/if}
      {/each}
  {/snippet}
  <div class="jobs">
    {@render rows(recent)}
    {#if finished.length}
      <button class="finished" aria-expanded={historyOpen} onclick={() => {
        if (historyOpen && selectedHandle && archived.has(selectedHandle)) oninspect(null);
        historyOpen = !historyOpen;
      }}>Finished: {finished.length}<span class="chevron" aria-hidden="true">›</span></button>
      {#if historyOpen}{@render rows(finished)}{/if}
    {:else if !jobs.length}
      <div class="empty">No commands or subagents.</div>
    {/if}
  </div>
</section>

<style>
  .monitor { color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: 12px; min-width: 0; }
  .reveal { display: flex; align-items: center; gap: 5px; max-width: 100%; background: none; border: 0; color: var(--vscode-textLink-foreground); padding: 0 var(--inset) 6px var(--indent); font-size: 11px; }
  .reveal svg { flex: none; }
  .reveal span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; }
  .reveal:hover bdi { text-decoration: underline; }
  button { color: inherit; font: inherit; cursor: pointer; }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .monitor-heading { padding: 0 var(--inset) 6px; }
  .child-log { max-height: 50vh; overflow-y: auto; overflow-wrap: anywhere; }
  .child-log :global(.tool pre) { max-height: none; overflow: visible; }
  .finished { display: flex; align-items: center; gap: 6px; width: 100%; text-align: left; background: transparent; border: 0; padding: 7px var(--inset); font-size: 11px; color: var(--vscode-descriptionForeground); }
  .finished:hover { background: var(--vscode-list-hoverBackground); }
  .job-header { --indent: calc(var(--inset) + var(--depth) * 12px); border-bottom: 1px solid var(--vscode-panel-border); }
  .job { width: 100%; display: flex; align-items: flex-start; text-align: left; gap: 6px; padding: 6px var(--inset) 6px var(--indent); border: 0; background: transparent; }
  .job:hover { background: var(--vscode-list-hoverBackground); }
  .job-body { min-width: 0; flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .job-top { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: baseline; gap: 6px; }
  .job-top .badge { overflow: hidden; text-overflow: ellipsis; }
  .job-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .badge { flex: none; text-transform: capitalize; color: var(--vscode-descriptionForeground); font-size: 10px; white-space: nowrap; }
  .badge.running { color: var(--vscode-charts-blue); }
  .badge.failed { color: var(--vscode-errorForeground); }
  .badge.completed { color: var(--vscode-charts-green); }
  .job-meta { color: var(--vscode-descriptionForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
  .job-location { display: flex; justify-content: space-between; gap: 6px; font-size: 11px; }
  .totals { white-space: nowrap; font-variant-numeric: tabular-nums; }
  .now { color: var(--vscode-textLink-foreground); font-size: 9px; font-weight: 700; }
  .empty { color: var(--vscode-descriptionForeground); padding: 8px var(--inset); line-height: 1.5; min-height: 0; height: auto; display: block; }
  .job-header.expanded { background: var(--vscode-list-inactiveSelectionBackground); }
  .job[aria-expanded="true"] .job-title { white-space: pre-wrap; overflow-wrap: anywhere; }
  .detail { padding: 3px var(--inset) 6px; background: color-mix(in srgb, var(--vscode-list-inactiveSelectionBackground, #8882) 40%, transparent); }
  .channel + .channel { margin-top: 6px; }
  .channel pre { max-height: 16vh; }
  .channel > div { color: var(--vscode-descriptionForeground); font-size: 10px; font-weight: 700; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0 0; padding: 6px; background: var(--vscode-textCodeBlock-background); font: var(--vscode-editor-font-size) var(--vscode-editor-font-family); overflow: auto; }
  .error { color: var(--vscode-errorForeground); margin-top: 10px; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
