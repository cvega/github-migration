<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import type { GitLabMembershipScope } from "$lib/source/gitlab-metrics/members.metric";
	import type { NumericObservation } from "$lib/source/types";

	let {
		scopes,
		omitted = 0,
		onclose,
	}: { scopes: GitLabMembershipScope[]; omitted?: number; onclose: () => void } = $props();

	function formatObservation(observation: NumericObservation): string {
		if (observation.kind === "unavailable") return `Unavailable (${observation.reason})`;
		const value = observation.value.toLocaleString();
		return observation.kind === "at-least" ? `At least ${value}` : value;
	}
</script>

<section class="rounded-lg border border-gray-700 bg-gray-900 p-4 text-[13px] text-[var(--workbench-text-muted)]" aria-labelledby="membership-scopes-title">
	<div class="flex items-center justify-between gap-3">
		<h3 id="membership-scopes-title" class="text-sm font-semibold text-[var(--workbench-text)]">Membership by scope</h3>
		<button type="button" onclick={onclose} aria-label="Close membership by scope" class="text-gray-400 transition-colors hover:text-gray-50">
			<Octicon name="x" size={16} />
		</button>
	</div>
	<div class="mt-3 overflow-x-auto">
		<table class="w-full table-fixed text-left sm:table-auto">
			<thead class="text-xs text-gray-400">
				<tr><th class="w-[32%] pb-2 pr-2 font-medium sm:w-auto">Scope</th><th class="w-[16%] pb-2 pr-2 font-medium sm:w-auto">Kind</th><th class="w-[25%] pb-2 pr-2 font-medium sm:w-auto">Direct members</th><th class="pb-2 font-medium">With inherited access</th></tr>
			</thead>
			<tbody>
				{#each scopes as scope (`${scope.kind}:${scope.path}`)}
					<tr class="border-t border-[var(--workbench-rule-muted)] align-top">
						<td class="break-all py-2 pr-3 font-mono text-[var(--workbench-text)]">{scope.path}</td>
						<td class="py-2 pr-3 capitalize">{scope.kind}</td>
						<td class="break-words py-2 pr-2 text-[var(--workbench-text)]">{formatObservation(scope.direct.observation)}</td>
						<td class="break-words py-2 text-[var(--workbench-text)]">{formatObservation(scope.effective.observation)}</td>
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
	{#if omitted > 0}
		<p class="mt-3">{omitted} further {omitted === 1 ? "scope was" : "scopes were"} collected but not listed; their counts are not shown.</p>
	{/if}
	<p class="mt-3">Counts don't add up across scopes. Group access doesn't migrate: grant it again with GitHub teams after import.</p>
</section>
