<script lang="ts">
  import { enhance } from "$app/forms";
  import type { PageData } from "./$types";

  type Review = NonNullable<PageData["review"]>;
  let { review, org, destination, change, action, busy, submit }: {
    review:Review; org:string; destination:string; change:(row:Review['rows'][number])=>void;
    action:string; busy:boolean; submit:NonNullable<Parameters<typeof enhance>[1]>;
  } = $props();
  let expanded = $state<string[]>([]);
  const groups = ["Matched to an existing GHES account","Left the company","Needs your choice","Teams"];
  const teams = $derived(review.rows.filter(r=>r.group==="Teams").length);
  const excluded = $derived(review.rows.filter(r=>!r.targetLogin).map(r=>r.login || r.name));
</script>

<section aria-label="Mapping suggestions" class="overflow-hidden rounded-md border border-gray-700 bg-gray-950 text-sm">
  <header class="flex flex-wrap items-center justify-between gap-4 p-4">
    <div class="min-w-0 flex-1 basis-80 break-words"><h2 class="text-lg font-semibold">{review.complete ? "" : "At least "}{review.rows.length-teams} {review.rows.length-teams === 1 ? "person" : "people"} and {teams} {teams === 1 ? "team" : "teams"} need a decision</h2>
      <p class="text-gray-400">From {review.repos.join(", ")} to {new URL(destination).host}/{org}.{review.date ? ` Profiled ${review.date.slice(0,10)}.` : ""}</p>
      {#if !review.complete}<p>Profile coverage is incomplete.</p>{/if}
    </div>
    <form method="POST" {action} use:enhance={submit}>
      <input type="hidden" name="intent" value={review.intent} />
      <button type="submit" disabled={busy || !review.count} class="rounded-md bg-green-700 px-4 py-2 font-semibold text-white disabled:opacity-50">Approve {review.count} suggestions</button>
    </form>
    {#if excluded.length}<p class="basis-full break-words text-gray-400">Still need a decision: {excluded.join(", ")}</p>{/if}
  </header>
  {#each groups as group (group)}
    {@const rows = review.rows.filter(r=>r.group===group)}
    {#if rows.length}
      <h3 class="border-y border-gray-700 bg-gray-900 px-4 py-2 font-semibold">{group} <span class="text-gray-400">{rows.length}</span></h3>
      {#each (expanded.includes(group) ? rows : rows.slice(0,2)) as row (row.sourceIdentity)}
        <div class="grid items-center gap-2 border-b border-gray-800 px-4 py-3 sm:grid-cols-[1fr_1fr_auto]">
          <div class="min-w-0 break-words"><strong>{row.name}</strong> <span class="text-gray-400">{row.login===row.name ? "" : row.login}</span></div>
          <span class={["min-w-0 break-words", {"text-amber-400":!row.targetLogin}]}>{row.detail}</span>
          <button type="button" class="justify-self-start rounded-md border border-gray-700 px-3 py-2" disabled={busy} onclick={()=>change(row)} aria-label={`Change mapping for ${row.name}`}>Change</button>
        </div>
      {/each}
      {#if rows.length > 2}<button type="button" class="m-2 rounded-md border border-gray-700 px-3 py-2" aria-expanded={expanded.includes(group)} onclick={()=>expanded=expanded.includes(group) ? expanded.filter(g=>g!==group) : [...expanded,group]}>{expanded.includes(group) ? "Show fewer" : `Show all ${rows.length}`}</button>{/if}
    {/if}
  {/each}
</section>
<aside class="rounded-md border border-gray-700 bg-gray-900 p-4 text-sm"><strong>Mapping is permanent</strong>
  <p class="mt-1 text-gray-400">Pull requests, reviews and comments can't be moved to another account after migration. Commits keep their original author. The app never creates accounts: every person maps to one that already exists on GHES.</p>
</aside>
