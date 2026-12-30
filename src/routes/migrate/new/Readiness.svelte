<script lang="ts">
	import { tick } from "svelte";
	import { describeRequestFailure, readApiErrorReason } from "$lib/api-error";
	import Octicon from "$lib/components/Octicon.svelte";
	import { type BatchImportPreview, shareMessages } from "$lib/migrate/batch-import-preview";
	import { destinationUnlockMessage } from "$lib/migrate/verification";
	import { visibilityLabel } from "$lib/repository-visibility";
	import { getSourceProviderAdapter } from "$lib/source-provider";
	import AssignedReview, { type ReviewedPreview } from "./AssignedReview.svelte";
	import ImportPreview from "./ImportPreview.svelte";
	import LaunchConfirm from "./LaunchConfirm.svelte";
	import MappingReview from "./MappingReview.svelte";
	import SourceHandling from "./SourceHandling.svelte";
	import type { NewMigrationController } from "./workflow.svelte";

	let { controller }: { controller: NewMigrationController } = $props();
	let repositoryReviewOpen = $state(false);
	const capabilities = $derived(
		getSourceProviderAdapter(controller.sourceProvider || "github").capabilities,
	);

	let result = $state<{ body: string; data?: BatchImportPreview; error?: string; reviewId?: string; stale?: boolean }>();
	const request = $derived(controller.batchPreviewRequest);
	const preview = $derived(result?.body === request ? result.data ?? null : null);
	const left = $derived(preview?.decisions?.left);
	const visibility = $derived(controller.assignedPath?.visibility ?? controller.form.state.targetRepoVisibility);
	let refresh = $state(0);
	const blocked = $derived(preview?.decisions?.message);
	const shareAccess = $derived(preview?.decisions?.shareAccess);
	const mappingBlocker = $derived(shareAccess && shareAccess !== "limited" ? null : blocked);
	let reviewing = $state(false);
	let reviewButton = $state<HTMLButtonElement>();
	const stale = $derived(result?.body === request && result.stale);
	const ready = $derived(!reviewing && !stale && ((!request && !controller.assignedProjects) || (!!preview && !blocked)));
	const previewError = $derived(result?.body === request ? result.error ?? "" : "");
	const previewPending = $derived(!!request && !preview && !previewError);

  const reviewUrl = $derived.by(() => {
    const params = new URLSearchParams({target:controller.targetProfileId,org:controller.targetOrg,provider:controller.sourceProvider,sourceOrigin:URL.parse(controller.sourceApiUrl)?.origin ?? ""});
    for (const repo of controller.mode === "single" ? [controller.effectiveSourceRepo] : controller.validRepos) params.append("repo",repo);
    return `/mannequins?${params}`;
  });

	async function finishReview(body: string, data?: ReviewedPreview) {
		if (body !== request) return;
		reviewing = false;
		if (data) result = { body, data, reviewId: data.reviewId };
		else result = { body, stale: true, error: "The selection could not be verified. Check your assignments and review mappings again." };
		await tick();
		reviewButton?.focus();
	}

	async function launchAssigned() {
		if (!ready || !request || !controller.assignedProjects) return;
		const body = request;
		await controller.launchAssigned(body, result?.reviewId);
		if (controller.error && result?.reviewId) finishReview(body);
	}

	function openReview() {
		controller.error = "";
		reviewing = true;
	}

	async function loadPreview(body: string, signal: AbortSignal) {
		try {
			const response = await fetch("/api/migrate/batches/preview", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body,
				signal,
			});
			if (!response.ok) throw new Error(await readApiErrorReason(response));
			const data: BatchImportPreview = await response.json();
			if (!signal.aborted) result = { body, data };
		} catch (error) {
			if (!signal.aborted) result = { body, error: describeRequestFailure(error, "Import preview failed") };
		}
	}

	$effect(() => {
		void refresh;
		reviewing = false;
		result = undefined;
		if (!request) return;
		const abort = new AbortController();
		void loadPreview(request, abort.signal);
		return () => abort.abort();
	});
</script>

{#if request && controller.assignedPath && reviewing}
	{#key request}
		<AssignedReview body={request} reviewId={result?.reviewId} path={controller.assignedPath}
			repositories={controller.pickedRepos} finish={finishReview} />
	{/key}
{/if}
{#if stale}
	<button type="button" class="policy-action mb-4 text-sm font-semibold" bind:this={reviewButton} onclick={openReview} disabled={reviewing || controller.submitting}>Review mappings again</button>
{/if}
{#if preview?.decisions}
	<section class="mb-4 flex flex-wrap items-center justify-between gap-4 rounded-md border border-gray-700 border-t-2 bg-gray-950 px-5 py-4 {blocked ? 'border-t-amber-500' : 'border-t-green-500'}" aria-live="polite">
		<div class="flex min-w-0 items-start gap-3">
			<Octicon name={blocked ? "alert" : "check"} size={16} class={blocked ? "shrink-0 text-amber-400" : "shrink-0 text-green-400"} />
			<div class="min-w-0 break-words">
				{#if left}
					<h3 class="font-semibold text-gray-100">{left.heading}</h3>
					<p class="mt-1 text-sm text-gray-400">
						{#if controller.assignedProjects}
              {#if left.mode === "suspended"}An administrator needs to create the required suspended accounts before launch.
              {:else if left.mode === "unset"}An administrator needs to configure the destination’s mapping policy before launch.
              {:else}The destination’s configured mapping policy applies to this migration.{/if}
						{:else if left.mode === "unset"}Choose how {left.host} maps people who left. It's chosen once for this target.
						{:else if left.mode === "suspended"}{left.existing} already have one. Create the rest on {left.host}, suspended, then check again. The list has each person's name, source username and email, and the GHES login to create (the same as the source username).
						{:else}This target's setting. Override anyone in Mappings before launching; after migration it can't be changed.{/if}
					</p>
				{/if}
				{#if shareAccess}<p class="text-sm text-amber-400">{shareMessages[shareAccess]}</p>{/if}
				{#if controller.assignedProjects && mappingBlocker && left && blocked !== left.heading && blocked !== preview.decisions.manual}
					<p class="text-sm text-amber-400">{blocked}</p>
				{/if}
				{#if preview.decisions.manual || (!left && mappingBlocker)}
					<h3 class="font-semibold text-gray-100">{preview.decisions.manual || blocked}</h3>
					<p class="mt-1 text-sm text-gray-400">{#if controller.assignedProjects}Review people for this migration. Only administrators can approve team access.{:else}Launch opens once everyone is decided.{/if}</p>
				{:else if !left && !blocked && preview.decisions.complete}
					<p class="font-semibold text-gray-100">All people and teams are mapped</p>
				{/if}
				{#if preview.decisions.lookupUnavailable}<p class="text-sm text-gray-400">GHES account lookup is unavailable. Check again before deciding.</p>{/if}
				{#if !preview.decisions.complete}<p class="text-sm text-gray-400">Profile coverage is incomplete. The export will be checked before upload.</p>{/if}
			</div>
		</div>
		{#if controller.assignedProjects}
			<button type="button" class="policy-action text-sm font-semibold" bind:this={reviewButton} onclick={openReview} disabled={reviewing || controller.submitting}>Review mappings</button>
		{:else if blocked || left}
			<div class="flex flex-wrap gap-2 text-sm font-semibold">
				{#if left?.mode === "unset"}<a class="policy-action" href="/setup#targets">Choose in Setup</a>{/if}
				{#if left?.csv}
					<a class="policy-action" download="suspended-accounts.csv" href={`data:text/csv;charset=utf-8,${encodeURIComponent(left.csv)}`}>Download list (CSV)</a>
				{/if}
				{#if left?.csv || preview.decisions.lookupUnavailable}
					<button class="policy-action" type="button" onclick={() => { result = undefined; refresh++; }}>Check again</button>
				{/if}
				<a class="policy-action" href={reviewUrl}>Review suggestions</a>
				<button type="submit" disabled={!!blocked || controller.submitting || !controller.readyForSubmission} class="rounded-md bg-green-600 px-3 py-2 text-white disabled:cursor-not-allowed disabled:bg-gray-800 disabled:text-gray-500">Start migration</button>
			</div>
		{/if}
	</section>
{/if}

<section class="overflow-hidden rounded-md border border-gray-700 border-t-2 {blocked ? 'border-t-amber-500' : 'border-t-green-500'} bg-gray-950">
	<header
		class="flex flex-col gap-5 border-b border-gray-700 bg-gray-900/55 px-5 py-5 sm:flex-row sm:items-center sm:justify-between lg:px-7 lg:py-6"
	>
		<div class="flex min-w-0 items-start gap-3">
			<span
				class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md {!ready ? 'bg-gray-800 text-gray-400' : 'bg-green-500/15 text-green-400'}"
			>
				<Octicon name={!ready ? "list-unordered" : "check-circle-fill"} size={24} />
			</span>
			<div class="min-w-0">
				<div class="flex flex-wrap items-center gap-2">
					<h2 class="text-lg font-semibold text-gray-50">{!ready ? (controller.mode === "batch" ? "Batch readiness" : "Migration readiness") : "Ready to launch"}</h2>
					{#if ready}<span class="text-xs font-medium text-green-400">{request ? "Import plan ready" : "All checks passed"}</span>{/if}
				</div>
				<p class="mt-1 text-sm text-gray-400">
					Review the route and repository destination before starting.
				</p>
			</div>
		</div>
		<div class="shrink-0 sm:text-right">
			<p class="text-2xl font-semibold text-gray-50">{preview?.repositoryCount ?? controller.reviewModel.repositoryCount}</p>
			<p class="text-xs text-gray-500">
				{controller.reviewModel.repositoryCount === 1 ? "repository" : "repositories"}
			</p>
		</div>
	</header>

	<div class="grid lg:grid-cols-[minmax(0,1fr)_20rem]">
		<div class="min-w-0">
			<section class="border-b border-gray-700 px-5 py-6 lg:px-7">
				<h3 class="text-xs font-semibold uppercase text-gray-500">Migration path</h3>
				<div
					class="mt-4 grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:items-center sm:gap-5"
				>
					<div class="flex min-w-0 items-center gap-3">
						<span
							class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-gray-800 text-gray-100"
						>
							<Octicon
								name={controller.sourceAdapter?.presentation.icon ?? "bitbucket-logo"}
								size={24}
							/>
						</span>
						<div class="min-w-0">
							<p class="text-xs font-medium uppercase text-gray-500">Source</p>
							<p class="mt-0.5 text-base font-semibold text-gray-100 {controller.assignedProjects ? "wrap-anywhere" : "truncate"}">
								{controller.assignedPath?.source ?? controller.sourcePlatformLabel}
							</p>
						</div>
					</div>

					<div class="flex items-center justify-center gap-2 text-gray-600">
						<span class="h-px w-5 bg-gray-700"></span>
						<span class="rotate-90 sm:rotate-0"><Octicon name="arrow-right" size={16} /></span>
						<span class="h-px w-5 bg-gray-700"></span>
					</div>

					<div class="flex min-w-0 items-center gap-3 sm:justify-end">
						<span
							class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-gray-800 text-gray-100"
						>
							<Octicon name="mark-github" size={24} />
						</span>
						<div class="min-w-0 sm:text-right">
							<p class="text-xs font-medium uppercase text-gray-500">Target</p>
							<p class="mt-0.5 text-base font-semibold text-gray-100 {controller.assignedProjects ? "wrap-anywhere" : "truncate"}">
								{controller.assignedPath ? controller.assignedPath.destination : controller.selectedTargetProfile
									? controller.targetDisplayName(controller.selectedTargetProfile)
									: "GitHub"}
							</p>
						</div>
					</div>
				</div>
				{#if visibility}<p class="mt-4 text-sm text-gray-400">Visibility: <span class="text-gray-100">{visibilityLabel(visibility)}</span></p>{/if}
				{#if controller.supportsVerificationHold}
					{@const description = "destination-unlock-preview"}
					<label class="mt-4 flex w-fit items-start gap-2 text-sm font-medium text-gray-100">
						<input type="checkbox" class="mt-1 size-4" bind:checked={controller.holdForVerification}
							aria-describedby={description} disabled={controller.submitting || controller.checking} />
						Hold destination for verification
					</label>
					<p id={description} class="mt-1 text-sm text-gray-400">{destinationUnlockMessage(controller.holdForVerification)}</p>
				{/if}
			</section>

			{#if request && controller.mode === "batch" && !blocked && (!controller.assignedProjects || controller.assignedPath?.groupedImports)}
				<ImportPreview {controller} {preview} {previewError} {previewPending} />
			{:else if controller.assignedProjects && previewPending}<p role="status">Checking assigned repositories…</p>
			{:else if previewError}<p role="alert">{previewError}</p>
			{/if}

			<section class="px-5 py-6 lg:px-7">
				<div class="flex flex-wrap items-end justify-between gap-3">
					<div>
						<h3 class="text-xs font-semibold uppercase text-gray-500">Repository mappings</h3>
						<p class="mt-1 text-sm text-gray-400">Resolved source and destination names.</p>
					</div>
					{#if controller.mode === "batch"}
						<button
							type="button"
							onclick={() => (repositoryReviewOpen = true)}
							class="inline-flex h-9 items-center gap-2 rounded-md border border-gray-600 px-3 text-xs font-medium text-gray-300 transition-colors hover:bg-gray-800 hover:text-gray-50"
						>
							<Octicon name="list-unordered" size={16} />
							Review all {controller.reviewModel.repositoryCount}
						</button>
					{/if}
				</div>

				<div class="mt-4 overflow-hidden rounded-md border border-gray-700 bg-gray-900/45">
					<div
						class="hidden grid-cols-[minmax(0,1fr)_2rem_minmax(0,1fr)] border-b border-gray-700 px-4 py-2 text-xs font-medium uppercase text-gray-500 sm:grid"
					>
						<span>Source repository</span>
						<span></span>
						<span>Target repository</span>
					</div>
					<div class="divide-y divide-gray-700">
						{#each controller.reviewModel.repositoryMappings as mapping, index (`${mapping.source}:${index}`)}
							<div
								class="grid gap-2 px-4 py-3.5 text-sm sm:grid-cols-[minmax(0,1fr)_2rem_minmax(0,1fr)] sm:items-center sm:gap-0"
							>
								<span class="truncate font-mono text-gray-300">{mapping.source}</span>
								<span class="hidden justify-self-center text-gray-600 sm:block">
									<Octicon name="arrow-right" size={12} />
								</span>
								<span class="truncate font-mono font-medium text-gray-100">{mapping.target}</span>
							</div>
						{/each}
					</div>
				</div>
				{#if controller.reviewModel.additionalRepositoryCount > 0}
					<p class="mt-2 text-xs text-gray-500">
						+ {controller.reviewModel.additionalRepositoryCount} more
					</p>
				{/if}
			</section>
		</div>

		<aside class="border-t border-gray-700 bg-gray-900/35 px-5 py-6 lg:border-l lg:border-t-0 lg:px-6">
			<h3 class="text-base font-semibold text-gray-100">Launch settings</h3>
			<p class="mt-1 text-xs text-gray-500">Execution behavior and current availability.</p>

			<div class="mt-5 border-t border-gray-700 pt-5">
				{#if capabilities.migrationMode && !controller.assignedProjects}
					<SourceHandling {controller} compact />
				{:else}
					<div class="mt-3 flex items-start gap-3">
						<span
							class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-blue-500/10 text-blue-400"
						>
							<Octicon name="gear" size={16} />
						</span>
						<div>
							<p class="text-sm font-medium text-gray-200">Server managed</p>
							<p class="mt-0.5 text-xs leading-5 text-gray-500">
								The source adapter controls source handling. Launching writes repository data to the destination.
							</p>
						</div>
					</div>
				{/if}
			</div>

			{#if !controller.assignedProjects}<div class="mt-5 border-t border-gray-700 pt-5">
				<p class="text-xs font-semibold uppercase text-gray-500">Capacity</p>
				<div class="mt-3 flex items-start gap-3">
					<span
						class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md {controller.atCapacity
							? 'bg-amber-500/10 text-amber-400'
							: 'bg-green-500/10 text-green-400'}"
					>
						<Octicon name={controller.atCapacity ? "hourglass" : "pulse"} size={16} />
					</span>
					<p class="pt-1 text-sm leading-5 text-gray-300">{controller.reviewModel.queueMessage}</p>
				</div>
			</div>{/if}
		</aside>
	</div>

	{#if controller.supportsDryRun}
		<p class="border-t border-gray-700 px-5 py-3 text-sm text-gray-400 lg:px-7">A dry run checks source access, target names, visibility, and mappings. It may create a temporary export for mapping review. Nothing is uploaded or imported.</p>
	{/if}
	<footer
		class="flex flex-col-reverse gap-3 border-t border-gray-700 bg-gray-900/45 px-5 py-4 sm:flex-row sm:items-center sm:justify-between lg:px-7"
	>
		<button
			type="button"
			disabled={controller.submitting || reviewing}
			onclick={() => { controller.error = ""; controller.goBack(); }}
			class="inline-flex h-10 items-center justify-center gap-2 rounded-md border border-gray-600 px-4 text-sm font-medium text-gray-300 transition-colors hover:bg-gray-800 hover:text-gray-50"
		>
			<Octicon name="chevron-left" size={16} />
			Back
		</button>
		<div class="flex flex-col gap-2 sm:flex-row">
			{#if controller.supportsDryRun}
				<button
					type="button"
					class="policy-action text-sm font-semibold disabled:opacity-50"
					disabled={controller.submitting || reviewing || stale || !request}
					onclick={() => controller.dryRun()}
				>{controller.checking ? "Checking…" : "Dry run"}</button>
			{/if}
			{#if controller.assignedProjects || (!blocked && !left)}
				<button
					type={controller.assignedProjects ? "button" : "submit"}
					onclick={launchAssigned}
					disabled={controller.submitting || (!controller.assignedProjects && !controller.readyForSubmission) || !ready}
					class="inline-flex h-10 items-center justify-center gap-2 rounded-md px-5 text-sm font-semibold text-white shadow-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 {controller
						.form.state.migrationMode === 'production'
						? 'bg-amber-600 hover:bg-amber-500'
						: 'bg-green-600 hover:bg-green-500'}"
				>
					{#if controller.submitting && !controller.checking}
						Starting...
					{:else}
						<Octicon name="rocket" size={16} />
						{controller.supportsDryRun || preview?.decisions ? "Start migration" : controller.reviewModel.launchLabel}
					{/if}
				</button>
			{/if}
		</div>
	</footer>
</section>

<MappingReview bind:open={repositoryReviewOpen} mappings={controller.reviewModel.allRepositoryMappings} />
<LaunchConfirm bind:open={controller.productionConfirmationOpen} repositoryCount={controller.reviewModel.repositoryCount} submitting={controller.submitting} error={controller.error} onConfirm={() => controller.confirmProductionLaunch()} />

<style>
	.policy-action { border: 1px solid var(--color-gray-600); border-radius: .375rem; background: var(--color-gray-800); padding: .5rem .75rem; color: var(--color-gray-100); }
</style>
