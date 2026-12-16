<script lang="ts">
  let { githubId }: { githubId?: string } = $props();
  let failed = $state<string>();
</script>

<span class="avatar user" aria-hidden="true">
  {#if githubId && githubId !== failed}
    {@const id = githubId}
    <img src={`https://avatars.githubusercontent.com/u/${id}?s=40`} referrerpolicy="no-referrer"
      alt="" width="16" height="16" onerror={() => failed = id} />
  {:else}
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
      <circle cx="8" cy="5" r="3" /><path d="M2.5 14a5.5 5.5 0 0 1 11 0" />
    </svg>
  {/if}
</span>

<style>
  .user { color: var(--vscode-charts-blue, #6bbaff); }
  img { border-radius: 50%; }
  svg { display: block; width: 100%; height: 100%; }
</style>
