<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import type { NumericObservation } from "$lib/source/types";

	let { people, teams, mapping }: {
		people: NumericObservation;
		teams: NumericObservation;
		mapping: { mapped: number; total: number; status: NumericObservation["kind"] } | null;
	} = $props();

	const id = $props.id();
	const allMapped = $derived(mapping?.status === "exact" && mapping.mapped === mapping.total);
	const peopleCount = $derived(count(people, "1 person", "people"));
	const teamCount = $derived(count(teams, "1 team", "teams"));
	const primary = "inline-flex min-h-9 items-center justify-center gap-2 rounded-md bg-green-600 px-3 py-2 text-sm font-semibold text-white hover:bg-green-500";

	function count(observation: NumericObservation, one: string, plural: string) {
		if (observation.kind === "unavailable") return `${plural} count unavailable`;
		if (observation.kind === "at-least") return `${observation.value}+ ${plural}`;
		return observation.value === 1 ? one : `${observation.value} ${plural}`;
	}
</script>

<section class="min-w-0 rounded-lg border border-gray-700 bg-gray-900 p-6" aria-labelledby={`${id}-title`}>
	<div class="flex items-start gap-3">
		<div class="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-green-600/15 text-green-400">
			<Octicon name={allMapped ? "check" : "people"} size={24} />
		</div>
		<div class="min-w-0">
			<h2 id={`${id}-title`} class="text-lg font-semibold text-gray-50">
				{#if allMapped}
					Everyone is mapped
				{:else if people.kind === "unavailable" || teams.kind === "unavailable"}
					People and teams to map
				{:else}
					{peopleCount} and {teamCount} to map
				{/if}
			</h2>
			{#if !allMapped}
				{#if people.kind === "unavailable" || teams.kind === "unavailable"}
					<p class="mt-1 text-sm text-gray-400">{peopleCount} · {teamCount}</p>
				{/if}
				<p class="mt-1 text-sm text-gray-400">Found across these projects. Map them before you migrate so imports don't stop to ask.</p>
			{/if}
		</div>
	</div>

	{#if mapping?.status === "exact"}
		<p id={`${id}-progress`} class="mt-4 text-sm text-gray-400">{mapping.mapped} of {mapping.total} people mapped</p>
		<progress class="mt-2 block h-1.5 w-full appearance-none overflow-hidden rounded-full bg-gray-800 [&::-moz-progress-bar]:bg-green-500 [&::-webkit-progress-bar]:bg-gray-800 [&::-webkit-progress-value]:bg-green-500" aria-labelledby={`${id}-progress`}
			value={mapping.mapped} max={mapping.total || 1}></progress>
	{:else if mapping?.status === "at-least"}
		<p class="mt-4 text-sm text-gray-400">{mapping.mapped}+ people mapped</p>
	{/if}

	<div class="mt-4 flex flex-wrap items-center justify-end gap-3">
		{#if allMapped}
			<a href="/mannequins" class="text-sm font-medium text-green-400 hover:underline">View mappings</a>
			<a href="/migrate" class={primary}>Start a migration <Octicon name="arrow-right" /></a>
		{:else}
			<a href="/mannequins" class={primary}>Map people <Octicon name="arrow-right" /></a>
		{/if}
	</div>
</section>
