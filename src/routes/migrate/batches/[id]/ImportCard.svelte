<script lang="ts">
	import { tick } from "svelte";
	import { invalidateAll } from "$app/navigation";
	import CompactButton from "$lib/components/CompactButton.svelte";
	import VerificationReview from "$lib/components/migrate/VerificationReview.svelte";
	import Octicon from "$lib/components/Octicon.svelte";
	import Pagination from "$lib/components/Pagination.svelte";
	import { formatRepoSize } from "$lib/format";
	import { type BatchImport, type BatchImportRepository, IMPORT_STEPS, importFailureMessage } from "$lib/migrate/batch-imports";
	import { type VerificationReview as VerificationReceipt, verificationLabels } from "$lib/migrate/verification";
	import AssignedReview from "../../new/AssignedReview.svelte";

	import ImportActions from "./ImportActions.svelte";
	import RunnerReleaseReview from "./RunnerReleaseReview.svelte";

	let { entry, scoped = false, verification, focused = false }: { entry: BatchImport; scoped?: boolean; verification?: VerificationReceipt; focused?: boolean } = $props();
	type Filter = "All" | "Failed" | "Problems";
	const statusColors = {
		Waiting: "text-violet-400",
		Pending: "text-gray-400",
		Complete: "text-green-400",
		Running: "text-blue-400",
		"Needs review": "text-orange-400",
		"Awaiting verification": "text-orange-400",
		"Needs an administrator": "text-red-400",
		Succeeded: "text-green-400",
		Failed: "text-red-400",
		Cancelled: "text-gray-400",
	};
	const stepIcons = { Complete: "check", Running: "sync", "Needs review": "alert", Failed: "x" } as const;

	function hasProblem(repository: BatchImportRepository) {
		return repository.status === "Missing from export" || repository.status === "Failed";
	}

	let openOverride = $state<boolean>();
	const open = $derived(focused || (openOverride ?? ["Running", "Failed", "Needs review", "Awaiting verification", "Needs an administrator", "Cancelled"].includes(entry.status)));
	let selected = $state<Filter>();
	const repositoriesPerPage = 25;
	let repositoryPage = $state(1);
	let search = $state("");
	const all = $derived(entry.repositories);
	const failed = $derived(all.filter(hasProblem));
	const sorted = $derived([...failed, ...all.filter((repository) => !hasProblem(repository))]);
	const results = $derived({ All: sorted, Failed: failed, Problems: failed });
	const filters = $derived<readonly Filter[]>(failed.length ? ["Problems", "All"] : ["All", "Failed"]);
	const filter = $derived(selected && filters.includes(selected) ? selected : filters[0] ?? "All");
	const needsAdmin = $derived(entry.status === "Needs an administrator");
	const showActions = $derived(!needsAdmin && (entry.actions?.canRestart || entry.actions?.canCancel));
	const matching = $derived(results[filter].filter((repo) => `${repo.source} ${repo.target ?? ""}`.toLowerCase().includes(search.trim().toLowerCase())));
	const totalPages = $derived(Math.max(1, Math.ceil(matching.length / repositoriesPerPage)));
	const currentPage = $derived(Math.min(repositoryPage, totalPages));
	const visible = $derived(matching.slice((currentPage - 1) * repositoriesPerPage, currentPage * repositoriesPerPage));
	const checkAttention = $derived(IMPORT_STEPS.find((step) => ["Failed", "Needs review"].includes(entry.steps[step]))
		?? IMPORT_STEPS.find((step) => entry.steps[step] === "Running"));
	const completedChecks = $derived(IMPORT_STEPS.filter((step) => entry.steps[step] === "Complete").length);
	const checkSummary = $derived(checkAttention ? `${checkAttention} (${entry.steps[checkAttention]})`
		: completedChecks === IMPORT_STEPS.length ? "All import checks completed"
		: completedChecks ? `${completedChecks} of ${IMPORT_STEPS.length} steps completed` : "No stages reported yet");
	const checkLabels = { Export: "Export archive", Check: "Validate archive", Upload: "Upload archive", Map: "Apply identity mappings", Import: "Import repositories", Unlock: "Unlock repositories" };
	const color = $derived(statusColors[entry.status]);
	const status = $derived(verification?.status === "approved" || verification?.status === "unlocking"
		? verificationLabels[verification.status] : entry.status);
	const titleId = $props.id();
	const binding = $derived(scoped ? entry.mappingReview?.archiveBinding : undefined);
	let reviewing = $state<string>();
	let reviewError = $state(false);
	let reviewForm = $state<HTMLFormElement>();
	let toggle = $state<HTMLButtonElement>();
	const runnerReview = $derived(scoped ? undefined : entry.runnerReview);

	async function finishReview(failed: boolean) {
		reviewing = undefined;
		reviewError = failed;
		try {
			await invalidateAll();
		} catch {
			reviewError = true;
		}
		await tick();
		(reviewForm?.querySelector<HTMLButtonElement>("button:enabled") ?? toggle)?.focus();
	}
</script>

<article aria-labelledby={titleId} class={["min-w-0 overflow-hidden", focused ? "" : "rounded-md border border-gray-700 bg-gray-900", {
		"border-t-red-500": entry.status === "Failed" || needsAdmin,
		"border-t-orange-500": entry.status === "Needs review",
		"border-t-blue-500": entry.status === "Running",
	}]}>
	{#if focused}
		<div class="px-4 pt-3 pb-2">
			<div class="flex flex-wrap items-center gap-2">
				<h3 id={titleId} class="flex items-center gap-2 text-lg font-semibold"><Octicon name="package" size={16} class="text-gray-400" />Import {entry.number}</h3>
				<span class="text-sm {color}">{status}</span>
			</div>
			<p class="mt-1 text-xs text-gray-400 [overflow-wrap:anywhere]">
				{all.length} {all.length === 1 ? "repository" : "repositories"} · {formatRepoSize(entry.sizeKb)}
				· {entry.projects.join(", ")} → {entry.targetOrganization}
			</p>
		</div>
	{:else}
	<button
		type="button"
		bind:this={toggle}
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
			<span class="rounded-full border border-current px-2 text-xs font-medium {color}">{status}</span>
			<span class={["text-xs text-gray-400 [overflow-wrap:anywhere]", { "basis-full": open }]}>
				From {entry.projects.join(", ")} to {entry.targetOrganization}
				<span aria-hidden="true"> · </span>
				{all.length} {all.length === 1 ? "repository" : "repositories"}, {formatRepoSize(entry.sizeKb)}
			</span>
		</span>
		{#if checkAttention}<span class="text-xs {statusColors[entry.steps[checkAttention]]}">{checkSummary}</span>{/if}
	</button>
	{/if}

	<div id={`${titleId}-body`} hidden={!open}>
		<details class="mx-4 my-2 rounded-md border border-[var(--workbench-rule)] bg-[var(--workbench-canvas-inset)]">
			<summary class="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm marker:hidden">
				<span class="inline-flex items-center gap-2 font-medium">
					{#if checkAttention}<Octicon name={stepIcons[entry.steps[checkAttention] as keyof typeof stepIcons]} size={12} class={statusColors[entry.steps[checkAttention]]} />
					{:else if completedChecks === IMPORT_STEPS.length}<Octicon name="check" size={12} class="text-green-400" />
					{:else}<span class="size-2 rounded-full border border-gray-400" aria-hidden="true"></span>{/if}
					{checkSummary}
				</span>
				<span class="inline-flex items-center gap-1 text-xs text-blue-400">View checks <Octicon name="chevron-down" size={12} /></span>
			</summary>
			<ul aria-label="Import checks" class="border-t border-[var(--workbench-rule)]">
				{#each IMPORT_STEPS as step (step)}
					<li class="flex justify-between gap-3 px-3 py-1.5 text-sm">
						<span>{checkLabels[step]}</span>
						<span class="text-xs {entry.steps[step] === "Complete" ? "text-green-400" : "text-gray-400"}">{entry.steps[step]}</span>
					</li>
				{/each}
			</ul>
		</details>
		{#if verification && all[0]}
			<VerificationReview id={all[0].migrationId} review={verification} onOpen={() => (openOverride = true)} />
		{/if}
		{#if entry.status === "Waiting" && entry.waitsFor !== undefined}
			<p class="border-t border-gray-700 px-4 py-3 text-sm text-gray-300 [overflow-wrap:anywhere]">
				Starts when import {entry.waitsFor} finishes. {entry.host} runs one import at a time.
			</p>
		{/if}
		{#if !needsAdmin}
			<div class="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
				<h3 class="flex items-center gap-2 text-sm font-semibold"><Octicon name="repo" size={16} class="text-gray-400" />Repositories</h3>
				{#if focused}
					<div class="relative min-w-0 max-w-full">
						<Octicon name="search" size={16} class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-gray-400" />
						<input type="search" aria-label="Search repositories" placeholder="Search repositories…" bind:value={search}
							oninput={() => (repositoryPage = 1)}
							class="min-w-0 max-w-full rounded-md border border-[var(--workbench-rule)] bg-[var(--workbench-canvas)] py-1.5 pr-2.5 pl-8 text-sm" />
					</div>
				{/if}
			</div>
		{/if}
		{#if !needsAdmin && !entry.mappingReview}
			<fieldset aria-label="Repository filters" class="flex flex-wrap gap-2 border-t border-gray-700 px-4 py-2">
				{#each filters as option (option)}
					<CompactButton aria-pressed={filter === option} onclick={() => { selected = option; repositoryPage = 1; }}>
						{option} {results[option].length}
					</CompactButton>
				{/each}
			</fieldset>
		{/if}
		{#if !needsAdmin}
		{#if focused}
			<div aria-hidden="true" class="hidden grid-cols-[minmax(0,1fr)_4rem_minmax(0,1fr)_6rem] gap-3 border-t border-gray-700 bg-[var(--workbench-canvas-inset)] px-4 py-2 text-xs text-gray-400 sm:grid">
				<span>Source repository</span><span>Size</span><span>Destination repository</span><span class="text-right">Status</span>
			</div>
		{/if}
		<ul aria-label="Repositories" class="bg-gray-950/40">
			{#each visible as repository (repository.migrationId)}
				<li class="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-t border-gray-700 px-4 py-2 text-xs sm:grid-cols-[minmax(0,1fr)_4rem_minmax(0,1fr)_6rem]">
					<a href={`/migrate/${repository.migrationId}`} class="w-fit font-mono text-blue-400 hover:underline [overflow-wrap:anywhere] max-sm:col-span-full">
						{repository.source}
					</a>
					<span class="tabular-nums text-gray-400 max-sm:order-2">{formatRepoSize(repository.sizeKb)}</span>
					<span class="font-mono text-gray-300 [overflow-wrap:anywhere] max-sm:order-1 max-sm:col-span-full empty:hidden sm:empty:block">{repository.target ?? ""}</span>
					<span class={["max-sm:order-2 sm:text-right", hasProblem(repository) ? "text-red-400" : "text-gray-300"]}>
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
		{#if !needsAdmin && totalPages > 1}
			<div class="px-4 pb-3">
				<Pagination page={currentPage} {totalPages} total={matching.length} limit={repositoriesPerPage} onPageChange={(page) => (repositoryPage = page)} />
			</div>
		{/if}
		{#if needsAdmin || entry.failures?.length || entry.mappingReview || entry.failureMessage || showActions}
			<div class="space-y-2 border-t border-gray-700 px-4 py-3 text-sm [overflow-wrap:anywhere] {entry.status === "Failed" || needsAdmin ? "bg-red-500/10" : "bg-orange-500/10"}">
				{#if entry.failureMessage && !verification?.grantRestorationFailed}
					<p class="flex gap-2"><Octicon name="alert" size={16} class="mt-0.5 shrink-0 {color}" /><span>{entry.failureMessage}</span></p>
				{/if}
				{#if needsAdmin && runnerReview}
					<div class="space-y-2 pl-6">
						<RunnerReleaseReview {runnerReview} repositories={all} focusAfter={() => toggle?.focus()} />
					</div>
				{:else if needsAdmin && !scoped}
					<p class="pl-6 text-gray-300">Later imports in this batch wait until an administrator resolves this one.</p>
				{/if}
				{#each entry.failures ?? [] as failure (failure)}
					<p class="flex gap-2">
						<Octicon name="alert" size={16} class="mt-0.5 shrink-0 {color}" />
						<span>{importFailureMessage(failure, entry)}</span>
					</p>
				{/each}
				{#if entry.mappingReview}
					<p class="flex gap-2"><Octicon name="alert" size={16} class="mt-0.5 shrink-0 {color}" /><span>{entry.mappingReview.message}</span></p>
					{#if reviewError}<p role="alert">Could not verify the saved export. Refresh the batch and check your assignments.</p>{/if}
					<form bind:this={reviewForm} method="POST" action={scoped ? "?/continueOwnedImport" : "?/continueImport"} class="flex flex-wrap gap-2">
						{#if !scoped}<CompactButton href="/mannequins">{entry.mappingReview.reviewLabel ?? "Open Mappings"}</CompactButton>{/if}
						{#if binding}
							<button type="button" class="compact-neutral-action" aria-haspopup="dialog"
								onclick={() => { reviewError = false; reviewing = binding; }}>Review mappings</button>
						{/if}
						<button class="compact-neutral-action continue-import" type="submit" name="member" value={entry.mappingReview.continueMember ?? ""} disabled={!entry.mappingReview.continueMember}>Continue import</button>
					</form>
				{:else if entry.failures?.some((failure) => failure.kind === "mapping")}
					<CompactButton href="/mannequins">Open Mappings</CompactButton>
				{/if}
				{#if showActions}<ImportActions {entry} {scoped} />{/if}
			</div>
		{/if}
	</div>
	{#if binding && reviewing === binding && all[0]}
		<AssignedReview member={all[0].migrationId} {binding} finish={finishReview} />
	{/if}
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
