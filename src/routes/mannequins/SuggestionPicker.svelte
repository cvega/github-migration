<script lang="ts">
	import type { SourceProvider } from "$lib/source-provider";

	type Report = {
		id: string;
		namespace: string;
		sourceApiUrl: string;
		sourceProvider: SourceProvider;
	};

	let { reports, targetId, targetHost, organization }: {
		reports: Report[];
		targetId: string;
		targetHost: string;
		organization: string;
	} = $props();

	let query = $state("");
	let selectedId = $state("");
	const search = $derived(query.trim().toLowerCase());
	const projects = $derived(reports.map((report) => {
		const { host, origin } = new URL(report.sourceApiUrl);
		return { ...report, host, origin };
	}));
	const matches = $derived(projects.filter(({ namespace, host }) =>
		namespace.toLowerCase().includes(search) || host.toLowerCase().includes(search)
	));
	const selected = $derived(projects.find(({ id }) => id === selectedId));
	const actionClass = "rounded-md border border-gray-600 bg-gray-900 px-3 py-2 text-center text-sm font-medium sm:shrink-0";
</script>

<details class="text-sm">
	<summary class="w-fit cursor-pointer py-1 font-semibold">Review suggestions</summary>
	<div class="mt-2 space-y-3">
		<p class="wrap-anywhere text-gray-400">
			<span class="mr-2">Destination</span><span class="text-gray-100">{targetHost} / {organization}</span>
		</p>
		<label class="block font-medium">
			Find a project or source
			<input type="search" bind:value={query}
				class="mt-1 block w-full min-w-0 rounded-md border border-gray-600 bg-gray-950 px-3 py-2" />
		</label>
		{#if matches.length}
			<fieldset class="max-h-40 min-w-0 divide-y divide-gray-800 overflow-y-auto rounded-md border border-gray-700">
				<legend class="sr-only">Project</legend>
				{#each matches as project (project.id)}
					<label class="flex cursor-pointer items-start gap-2 px-3 py-2 hover:bg-gray-900">
						<input type="radio" name="suggestion-project" value={project.id}
							bind:group={selectedId} class="mt-0.5 shrink-0" />
						<span class="flex min-w-0 flex-1 flex-col wrap-anywhere sm:flex-row sm:justify-between sm:gap-4">
							<span>{project.namespace}</span>
							<span class="text-gray-400">{project.host}</span>
						</span>
					</label>
				{/each}
			</fieldset>
		{:else}
			<p role="status" class="py-2 text-gray-400">No projects match your search</p>
		{/if}
		<div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
			{#if selected}
				<p class="flex-1 wrap-anywhere text-gray-400">{selected.namespace} · {selected.host}</p>
				<a class={`${actionClass} hover:bg-gray-800`} href={`/mannequins?${new URLSearchParams({
					target: targetId,
					org: organization,
					provider: selected.sourceProvider,
					sourceOrigin: selected.origin,
					run: selected.id,
				})}`}>Review project suggestions</a>
			{:else}
				<button type="button" disabled class={`${actionClass} opacity-50`}>Review project suggestions</button>
			{/if}
		</div>
	</div>
</details>
