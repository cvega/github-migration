<script lang="ts">
	import { tick } from "svelte";
	import { deserialize } from "$app/forms";
	import { invalidateAll } from "$app/navigation";
	import CompactButton from "$lib/components/CompactButton.svelte";
	import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
	import Octicon from "$lib/components/Octicon.svelte";
	import { ConfirmAction } from "$lib/confirm-action.svelte";
	import { formatDateTime, formatRepoSize } from "$lib/format";
	import { type BatchImport, type BatchImportRepository, IMPORT_STEPS, importFailureMessage } from "$lib/migrate/batch-imports";
	import AssignedReview from "../../new/AssignedReview.svelte";

	import ImportActions from "./ImportActions.svelte";

	let { entry, scoped = false }: { entry: BatchImport; scoped?: boolean } = $props();
	type Filter = "All" | "Failed" | "Problems";
	const statusColors = {
		Waiting: "text-violet-400",
		Running: "text-blue-400",
		"Needs review": "text-orange-400",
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
	const open = $derived(openOverride ?? ["Running", "Failed", "Needs review", "Needs an administrator", "Cancelled"].includes(entry.status));
	let selected = $state<Filter>();
	let showAll = $state(false);
	const all = $derived(entry.repositories);
	const failed = $derived(all.filter(hasProblem));
	const sorted = $derived([...failed, ...all.filter((repository) => !hasProblem(repository))]);
	const results = $derived({ All: sorted, Failed: failed, Problems: failed });
	const filters = $derived<readonly Filter[]>(failed.length ? ["Problems", "All"] : ["All", "Failed"]);
	const filter = $derived(selected && filters.includes(selected) ? selected : filters[0] ?? "All");
	const needsAdmin = $derived(entry.status === "Needs an administrator");
	const showActions = $derived(!needsAdmin && (entry.actions?.canRestart || entry.actions?.canCancel));
	const visible = $derived(showAll ? results[filter] : results[filter].slice(0, 5));
	const color = $derived(statusColors[entry.status]);
	const titleId = $props.id();
	const binding = $derived(scoped ? entry.mappingReview?.archiveBinding : undefined);
	let reviewing = $state<string>();
	let reviewError = $state(false);
	let reviewForm = $state<HTMLFormElement>();
	let toggle: HTMLButtonElement;
	const runnerReview = $derived(scoped ? undefined : entry.runnerReview);
	const acknowledgement = new ConfirmAction("Could not acknowledge the runner release.");
	let release = $state<{ leader: string; token: string; repositories: readonly BatchImportRepository[] }>();

	function openAcknowledgement() {
		if (!runnerReview || runnerReview.acknowledged) return;
		release = { ...runnerReview, repositories: [...all] };
		acknowledgement.show({ clearError: true });
	}

	async function acknowledge() {
		if (!release || acknowledgement.submitting) return;
		const body = new FormData();
		body.set("leader", release.leader);
		body.set("token", release.token);
		await acknowledgement.submit(async () => {
			const response = await fetch("?/acknowledgeRunnerRelease", {
				method: "POST", headers: { accept: "application/json" }, body,
			});
			const result = deserialize(await response.text());
			if (result.type === "failure" && typeof result.data?.error === "string") return result.data.error;
			if (result.type !== "success" || result.data?.acknowledged !== true)
				return "Could not acknowledge the runner release.";
			await invalidateAll();
			acknowledgement.close();
			await tick();
			toggle.focus();
			return null;
		});
	}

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

<article aria-labelledby={titleId} class={["min-w-0 overflow-hidden rounded-md border border-gray-700 bg-gray-900", {
		"border-t-red-500": entry.status === "Failed" || needsAdmin,
		"border-t-orange-500": entry.status === "Needs review",
		"border-t-blue-500": entry.status === "Running",
	}]}>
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
		{#if !needsAdmin && !entry.mappingReview}
			<fieldset aria-label="Repository filters" class="flex flex-wrap gap-2 border-t border-gray-700 px-4 py-2">
				{#each filters as option (option)}
					<CompactButton aria-pressed={filter === option} onclick={() => { selected = option; showAll = false; }}>
						{option} {results[option].length}
					</CompactButton>
				{/each}
			</fieldset>
		{/if}
		{#if !needsAdmin}
		<ul class="bg-gray-950/40">
			{#each visible as repository (repository.migrationId)}
				<li class="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-t border-gray-700 px-4 py-2 text-xs sm:grid-cols-[minmax(0,1fr)_5rem_minmax(0,1fr)_8rem]">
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
		{#if !needsAdmin && results[filter].length > 5}
			<div class="flex flex-wrap items-center justify-between gap-2 border-t border-gray-700 px-4 py-2 text-xs text-gray-400">
				<span>Showing {visible.length} of {results[filter].length} repositories</span>
				<CompactButton onclick={() => (showAll = !showAll)}>{showAll ? "Show fewer" : "Show all"}</CompactButton>
			</div>
		{/if}
		{#if needsAdmin || entry.failures?.length || entry.mappingReview || entry.failureMessage || showActions}
			<div class="space-y-2 border-t border-gray-700 px-4 py-3 text-sm [overflow-wrap:anywhere] {entry.status === "Failed" || needsAdmin ? "bg-red-500/10" : "bg-orange-500/10"}">
				{#if entry.failureMessage}
					<p class="flex gap-2"><Octicon name="alert" size={16} class="mt-0.5 shrink-0 {color}" /><span>{entry.failureMessage}</span></p>
				{/if}
				{#if needsAdmin && runnerReview?.acknowledged}
					<p role="status" class="pl-6 text-gray-300">
						{#if runnerReview.actor && runnerReview.at}
							Runner release acknowledged by {runnerReview.actor} on <time datetime={runnerReview.at}>{formatDateTime(runnerReview.at)}</time>.
						{:else}
							Runner release acknowledged.
						{/if}
					</p>
				{:else if needsAdmin && runnerReview}
					<p class="pl-6 text-gray-300">The runner released appliance capacity. Acknowledge the release to let other imports in this batch proceed when eligible.</p>
					<CompactButton aria-haspopup="dialog" onclick={openAcknowledgement}>Acknowledge release</CompactButton>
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

<ConfirmDialog
	bind:open={acknowledgement.open}
	title="Acknowledge runner release?"
	confirmPhrase="acknowledge"
	submitLabel="Acknowledge"
	inputId={`${titleId}-acknowledge`}
	submitting={acknowledgement.submitting}
	error={acknowledgement.error}
	tone="warning"
	onConfirm={acknowledge}
>
	{#snippet body()}
		<p>This lifts the batch hold from this import. These repositories stay in administrator review, and any existing locks stay in place.</p>
		<!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard access to the scrollable repository list) -->
		<!-- biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard access to the scrollable repository list. -->
		<section aria-label="Affected repositories" tabindex="0" class="max-h-[25dvh] overflow-y-auto rounded border border-gray-700 p-2">
			<ul class="space-y-1 text-sm font-mono [overflow-wrap:anywhere]">
				{#each release?.repositories ?? [] as repository (repository.migrationId)}
					<li>{repository.target ?? repository.source}</li>
				{/each}
			</ul>
		</section>
	{/snippet}
</ConfirmDialog>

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
