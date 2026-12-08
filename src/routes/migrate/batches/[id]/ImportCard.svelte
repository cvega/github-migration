<script lang="ts">
	import CompactButton from "$lib/components/CompactButton.svelte";
	import Octicon from "$lib/components/Octicon.svelte";
	import { formatRepoSize } from "$lib/format";
	import { type BatchImport, type BatchImportRepository, IMPORT_STEPS, importFailureMessage } from "$lib/migrate/batch-imports";

	import ImportActions from "./ImportActions.svelte";

	let { entry }: { entry: BatchImport } = $props();
	type Filter = "All" | "Failed" | "Problems" | "Locked" | "Not created";
	const statusColors = {
		Waiting: "text-violet-400",
		Running: "text-blue-400",
		"Needs review": "text-orange-400",
		"Needs an administrator": "text-orange-400",
		Succeeded: "text-green-400",
		Failed: "text-red-400",
		Cancelled: "text-gray-400",
	};
	const stepIcons = { Complete: "check", Running: "sync", "Needs review": "alert", Failed: "x" } as const;

	function repositoryFilter(repository: BatchImportRepository): Filter {
		switch (repository.status) {
			case "Missing from export":
			case "Failed": return "Failed";
			case "On GHES, locked": return "Locked";
			case "Not created": return "Not created";
			default: return "All";
		}
	}

	let openOverride = $state<boolean>();
	const open = $derived(openOverride ?? ["Running", "Failed", "Needs review", "Needs an administrator", "Cancelled"].includes(entry.status));
	let selected = $state<Filter>();
	let showAll = $state(false);
	const all = $derived(entry.repositories);
	const failed = $derived(all.filter((repository) => repositoryFilter(repository) === "Failed"));
	const locked = $derived(all.filter((repository) => repositoryFilter(repository) === "Locked"));
	const notCreated = $derived(all.filter((repository) => repositoryFilter(repository) === "Not created"));
	const sorted = $derived([...failed, ...locked, ...notCreated, ...all.filter((repository) => repositoryFilter(repository) === "All")]);
	const results = $derived({ All: sorted, Failed: failed, Problems: failed, Locked: locked, "Not created": notCreated });
	const filters = $derived<Filter[]>(entry.failures?.some((failure) => failure.kind === "after-start")
		? ["Locked", "Not created", "All"]
		: failed.length ? ["Problems", "All"] : ["All", "Failed", "Locked"]);
	const defaultFilter = $derived(filters[0] === "Locked" && !locked.length ? "Not created" : filters[0]!);
	const filter = $derived(selected && filters.includes(selected) ? selected : defaultFilter);
	const visible = $derived(showAll ? results[filter] : results[filter].slice(0, 5));
	const color = $derived(statusColors[entry.status]);
	const titleId = $props.id();
</script>

<article aria-labelledby={titleId} class={["min-w-0 overflow-hidden rounded-md border border-gray-700 bg-gray-900", {
		"border-t-red-500": entry.status === "Failed",
		"border-t-orange-500": entry.status === "Needs review" || entry.status === "Needs an administrator",
		"border-t-blue-500": entry.status === "Running",
	}]}>
	<button
		type="button"
		aria-expanded={open}
		aria-controls={`${titleId}-body`}
		onclick={() => (openOverride = !open)}
		class="flex min-h-12 w-full flex-wrap items-start justify-between xl:flex-nowrap gap-x-4 gap-y-2 px-4 py-2 text-left hover:bg-gray-800 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-400"
	>
		<span class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
			<span id={titleId} class="inline-flex items-center gap-2 font-semibold text-gray-100">
				<Octicon name={open ? "chevron-down" : "chevron-right"} size={12} />
				Import {entry.number}
			</span>
			<span class="rounded-full border border-current px-2 text-xs font-medium {color}">{entry.status}</span>
			<span class={["text-xs text-gray-400 [overflow-wrap:anywhere]", { "basis-full": open }]}>
				From {entry.projects.join(", ")} to {entry.targetOrganization}
				<span aria-hidden="true"> · </span>
				{all.length} {all.length === 1 ? "repository" : "repositories"}, {formatRepoSize(entry.sizeKb)}
			</span>
		</span>
		<span class="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-400 max-sm:max-w-full">
			{#each IMPORT_STEPS as step (step)}
				{@const state = entry.steps[step]}
				{#if step !== "Export"}<span class="hidden text-gray-600 sm:inline" aria-hidden="true">—</span>{/if}
				<span class="inline-flex items-center gap-1">
					<span class={state === "Complete" ? "text-green-400" : state === "Pending" ? "text-gray-500" : statusColors[state]}>
						{#if state === "Pending"}
							<span class="inline-block size-2 rounded-full border border-current" aria-hidden="true"></span>
						{:else}
							<Octicon name={stepIcons[state]} size={12} />
						{/if}
					</span>
					<span class={state === "Complete" || state === "Pending" ? "" : `font-semibold ${statusColors[state]}`}>{step}</span>
					<span class="sr-only">({state})</span>
				</span>
			{/each}
		</span>
	</button>

	<div id={`${titleId}-body`} hidden={!open}>
		{#if entry.status === "Waiting" && entry.waitsFor !== undefined}
			<p class="border-t border-gray-700 px-4 py-3 text-sm text-gray-300 [overflow-wrap:anywhere]">
				Starts when import {entry.waitsFor} finishes. {entry.host} runs one import at a time.
			</p>
		{/if}
		{#if entry.status !== "Needs an administrator" && !entry.mappingReview}
			<fieldset aria-label="Repository filters" class="flex flex-wrap gap-2 border-t border-gray-700 px-4 py-2">
				{#each filters as option (option)}
					<CompactButton aria-pressed={filter === option} onclick={() => { selected = option; showAll = false; }}>
						{option} {results[option].length}
					</CompactButton>
				{/each}
			</fieldset>
		{/if}
		{#if entry.status !== "Needs an administrator"}
		<ul class="bg-gray-950/40">
			{#each visible as repository (repository.migrationId)}
				<li class="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-t border-gray-700 px-4 py-2 text-xs sm:grid-cols-[minmax(0,1fr)_5rem_minmax(0,1fr)_8rem]">
					<a href={`/migrate/${repository.migrationId}`} class="w-fit font-mono text-blue-400 hover:underline [overflow-wrap:anywhere] max-sm:col-span-full">
						{repository.source}
					</a>
					<span class="tabular-nums text-gray-400 max-sm:order-2">{formatRepoSize(repository.sizeKb)}</span>
					<span class="font-mono text-gray-300 [overflow-wrap:anywhere] max-sm:order-1 max-sm:col-span-full empty:hidden sm:empty:block">{repository.target ?? ""}</span>
					<span class={["max-sm:order-2 sm:text-right", repositoryFilter(repository) === "Failed" ? "text-red-400" : repositoryFilter(repository) === "Locked" ? "text-orange-400" : "text-gray-300"]}>
						{repository.status}
					</span>
					{#if repository.failureMessage}
						<p class="col-span-full text-red-300 max-sm:order-last [overflow-wrap:anywhere]">{repository.failureMessage}</p>
					{/if}
				</li>
			{:else}
				<li class="border-t border-gray-700 px-4 py-3 text-sm text-gray-400">No repositories match this filter.</li>
			{/each}
		</ul>
		{/if}
		{#if entry.status !== "Needs an administrator" && results[filter].length > 5}
			<div class="flex flex-wrap items-center justify-between gap-2 border-t border-gray-700 px-4 py-2 text-xs text-gray-400">
				<span>Showing {visible.length} of {results[filter].length} repositories</span>
				<CompactButton onclick={() => (showAll = !showAll)}>{showAll ? "Show fewer" : "Show all"}</CompactButton>
			</div>
		{/if}
		{#if entry.failures?.length || entry.mappingReview || entry.failureMessage || entry.actions?.canRestart || entry.actions?.canCancel}
			<div class="space-y-2 border-t border-gray-700 px-4 py-3 text-sm [overflow-wrap:anywhere] {entry.status === "Failed" ? "bg-red-500/10" : "bg-orange-500/10"}">
				{#if entry.failureMessage}
					<p class="flex gap-2"><Octicon name="alert" size={16} class="mt-0.5 shrink-0 {color}" /><span>{entry.failureMessage}</span></p>
				{/if}
				{#each entry.failures ?? [] as failure (failure)}
					<p class="flex gap-2">
						<Octicon name="alert" size={16} class="mt-0.5 shrink-0 {color}" />
						<span>{importFailureMessage(failure, entry)}</span>
					</p>
				{/each}
				{#if entry.mappingReview}
					<p class="flex gap-2"><Octicon name="alert" size={16} class="mt-0.5 shrink-0 {color}" /><span>{entry.mappingReview.message}</span></p>
					<form method="POST" action="?/continueImport" class="flex flex-wrap gap-2">
						<CompactButton href="/mannequins">Open Mappings</CompactButton>
						<button class="compact-neutral-action continue-import" type="submit" name="member" value={entry.mappingReview.continueMember ?? ""} disabled={!entry.mappingReview.continueMember}>Continue import</button>
					</form>
				{:else if entry.failures?.some((failure) => failure.kind === "mapping")}
					<CompactButton href="/mannequins">Open Mappings</CompactButton>
				{/if}
				{#if entry.actions?.canRestart || entry.actions?.canCancel}<ImportActions {entry} />{/if}
				{#if locked.length}
					<p class="text-xs text-gray-400">Restart isn’t offered while repositories from this import are locked on GHES. Other imports in the batch keep their own status.</p>
				{/if}
			</div>
		{/if}
	</div>
</article>

<style>
	.continue-import:enabled {
		color: var(--button-primary-fgColor-rest);
		border-color: var(--button-primary-borderColor-rest);
		background: var(--button-primary-bgColor-rest);
	}
	.continue-import:enabled:hover { background: var(--button-primary-bgColor-hover); }

	fieldset :global(button[aria-pressed="true"]) {
		border-color: var(--fgColor-accent);
		background: var(--bgColor-accent-muted);
	}
</style>
