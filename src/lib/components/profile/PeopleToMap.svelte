<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import type { NumericObservation } from "$lib/source/types";

	let { people, teams, mapping, canViewMappings = true }: {
		canViewMappings?: boolean;
		people: NumericObservation;
		teams: NumericObservation;
		mapping: { mapped: number; total: number; status: NumericObservation["kind"]; teamsRemaining?: number; destination?: string; href?: string } | null;
	} = $props();

	const id = $props.id();
	const allMapped = $derived(mapping?.status === "exact" && mapping.mapped === mapping.total && !mapping.teamsRemaining);
	const peopleCount = $derived(count(mapping?.destination ? { kind: "exact", value: mapping.total - mapping.mapped } : people, "1 person", "people"));
	const teamCount = $derived(count(mapping?.teamsRemaining === undefined ? teams : { kind: "exact", value: mapping.teamsRemaining }, "1 team", "teams"));
	const primary = "inline-flex min-h-9 items-center justify-center gap-2 rounded-md bg-green-600 px-3 py-2 text-sm font-semibold text-white hover:bg-green-500";

	function count(observation: NumericObservation, one: string, plural: string) {
		if (observation.kind === "unavailable") return `${plural} count unavailable`;
		if (observation.kind === "at-least") return `${observation.value}+ ${plural}`;
		return observation.value === 1 ? one : `${observation.value} ${plural}`;
	}
</script>

<section class="min-w-0 rounded-lg border border-gray-700 bg-gray-900 p-4 sm:p-6" aria-labelledby={`${id}-title`}>
	<div class="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
		<div class="flex min-w-0 items-start gap-3">
			<div class="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-green-600/15 text-green-400">
				<Octicon name={allMapped ? "check" : "people"} size={24} />
			</div>
			<div class="min-w-0">
				<h2 id={`${id}-title`} class="text-lg font-semibold text-gray-50">
					{allMapped ? "Everyone is mapped" : !mapping || people.kind === "unavailable" || teams.kind === "unavailable"
						? "People and teams"
						: `${peopleCount} and ${teamCount} to map`}
				</h2>
				{#if mapping?.destination}
					<p class="mt-1 break-words text-sm text-gray-400">Mappings for {mapping.destination} on GitHub Enterprise Server.</p>
				{:else if !allMapped}
					{#if !mapping || people.kind === "unavailable" || teams.kind === "unavailable"}
						<p class="mt-1 text-sm text-gray-400">{peopleCount} · {teamCount}</p>
					{/if}
					<p class="mt-1 text-sm text-gray-400">{mapping ? "Found across these projects. Map them before you migrate so imports don't stop to ask." : "Found across these projects."}</p>
				{/if}
			</div>
		</div>
		<div class="flex shrink-0 flex-wrap items-center gap-3 lg:justify-end">
			{#if canViewMappings}<a href={mapping?.href ?? "/mannequins"} class={allMapped ? "text-sm font-medium text-blue-400 hover:underline" : primary}>{allMapped ? "View mappings" : "Map people"}</a>{/if}
			{#if allMapped}<a href="/migrate" class={primary}>Start a migration</a>{/if}
			{#if !canViewMappings && !allMapped}<p class="text-sm text-gray-400">Ask an administrator to review mappings.</p>{/if}
		</div>
	</div>

	{#if mapping?.status === "exact"}
		<p id={`${id}-progress`} class="mt-4 text-sm text-gray-400">{mapping.mapped} of {mapping.total} people mapped</p>
		<progress class="mt-2 block h-1.5 w-full appearance-none overflow-hidden rounded-full bg-gray-800 [&::-moz-progress-bar]:bg-green-500 [&::-webkit-progress-bar]:bg-gray-800 [&::-webkit-progress-value]:bg-green-500" aria-labelledby={`${id}-progress`}
			value={mapping.mapped} max={mapping.total || 1}></progress>
	{:else if mapping?.status === "at-least"}
		<p class="mt-4 text-sm text-gray-400">{mapping.mapped}+ people mapped</p>
	{/if}
</section>
