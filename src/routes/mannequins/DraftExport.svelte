<script lang="ts">
  import { MAX_CSV_ROWS } from "$lib/migrate/csv-limits";

  let { target, org, sourceKind, sourceOrigin }: { target: string; org: string; sourceKind: string; sourceOrigin: string } = $props();
  const url = $derived(`/mannequins/export?${new URLSearchParams({ target, org, sourceKind, sourceOrigin })}`);
  type Summary = {status: "unavailable"; count: null; reserved: null} | {status: "exact" | "at-least"; count: number; reserved: number};
  async function loadSummary(path: string): Promise<Summary> {
    const response = await fetch(`${path}&draft=summary`);
    if (!response.ok) throw new Error("Draft unavailable");
    return response.json();
  }
  const summary = $derived(loadSummary(url));
</script>

<section class="space-y-2 border-t border-gray-700 pt-3" aria-label="Profiled identities">
  <h4 class="font-semibold">Profiled identities to map</h4>
  {#await summary}
    <p class="text-sm text-gray-400">Checking profile coverage…</p>
  {:then result}
    {#if result.status === "unavailable"}
      <p class="text-sm text-gray-400">Profile identity counts are unavailable.</p>
    {:else}
      <p class="text-sm text-gray-400">{result.status === "at-least" ? "At least " : ""}{result.count} unmapped · {result.status === "at-least" ? "at least " : ""}{result.reserved} reserved logins</p>
      {#if result.count > MAX_CSV_ROWS}
        <p class="text-sm text-gray-400">This draft exceeds the {MAX_CSV_ROWS} row import limit.</p>
      {:else if result.count}
        <a class="text-blue-400 hover:underline" data-sveltekit-reload href={`${url}&draft=csv`}>Download draft CSV</a>
        <p class="text-sm text-gray-400">Suggestions use up to 100 {sourceKind.endsWith(":team") ? "organization teams" : "GHES logins"}. Review targets before importing.</p>
      {/if}
    {/if}
  {:catch}
    <p class="text-sm text-gray-400">Could not load the mapping draft.</p>
  {/await}
</section>
