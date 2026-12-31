<script lang="ts">
	import { onMount } from "svelte";
	import { goto, invalidateAll } from "$app/navigation";
	import { page } from "$app/state";
	import CompactButton from "$lib/components/CompactButton.svelte";
	import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
	import MigrationCard from "$lib/components/migrate/MigrationCard.svelte";
	import MigrationForm from "$lib/components/migrate/MigrationForm.svelte";
	import MigrationRouteStatus from "$lib/components/migrate/MigrationRouteStatus.svelte";
	import VerificationReview from "$lib/components/migrate/VerificationReview.svelte";
	import Octicon from "$lib/components/Octicon.svelte";
	import Pagination from "$lib/components/Pagination.svelte";
	import { formatDateTime } from "$lib/format";
	import type { BatchImport } from "$lib/migrate/batch-imports";
	import { STATE_LABELS } from "$lib/migrate/migration-display";
	import { pollScopedPage } from "$lib/migrate/scoped-poll";
	import { awaitingVerificationCount } from "$lib/migrate/verification";
	import type { ActionData, PageData } from "./$types";
	import { BatchDetailController } from "./batch.svelte";
	import ImportCard from "./ImportCard.svelte";
	import RunnerReleaseReview from "./RunnerReleaseReview.svelte";

	let { data, form }: { form?: ActionData; data: PageData & { imports?: readonly BatchImport[] } } = $props();
	const imports = $derived(data.imports);
	let selectedImport = $state<{ batchId: string; number: number }>();
	// Keep every action-required import visible when the batch needs intervention.
	const focusedImports = $derived(imports && imports.length > 1 && !data.mappingReviews?.length &&
		imports.every((entry) => ["Waiting", "Running", "Succeeded"].includes(entry.status)) ? imports : undefined);
	const selectedEntry = $derived(focusedImports?.find((entry) => selectedImport?.batchId === batch.id && entry.number === selectedImport.number)
		?? focusedImports?.find((entry) => entry.status === "Running") ?? focusedImports?.[0]);
	const controller = new BatchDetailController({
		getData: () => data,
		getSearchParams: () => page.url.searchParams,
		invalidateAll,
		goto,
		watchScopedPage: pollScopedPage,
	});
	const batch = $derived(controller.batch);
	const wait = $derived(data.applianceWait);
	const showQueuePaused = $derived((data.batchAdmissionHold ?? controller.queueBlocked) && !imports && !data.mappingReviews?.length && (!data.scoped || !batch.groupRepositories));
	const hasRunnerAction = $derived(Object.values(data.runnerReviews ?? {}).some((review) => !review.acknowledged));
	const groupedMembers = $derived(new Set([...(imports ?? []), ...(data.mappingReviews ?? [])].flatMap((entry) => entry.repositories.map((row) => row.migrationId))));
	const migrationsResult = $derived(controller.migrations);
	const restartableCount = $derived(controller.restartableCount);
	const activeCount = $derived(controller.activeCount);
	const heldCount = $derived(awaitingVerificationCount(batch));
	const sourcePlatform = $derived(controller.sourcePlatform);
	const targetPlatform = $derived(controller.targetPlatform);
	const liveById = $derived(controller.liveById);

	onMount(() => controller.mount());
	$effect(() => controller.scheduleRefreshForLatestEvent());
	const awaitingApproval = $derived(Object.values(data.verificationReviews ?? {}).some(
		(review) => review.status === "awaiting_verification" || review.status === "approved",
	));
	$effect(() => {
		if (!data.scoped && awaitingApproval) return pollScopedPage();
	});
</script>

<div class="space-y-6">
	<header class="flex flex-wrap items-start justify-between gap-4">
		<div>
			<div class="flex flex-wrap items-center gap-3">
				<h1 class="text-[28px] font-semibold tracking-tight text-gray-50 sm:text-[32px]">Batch Migration</h1>
				{#if showQueuePaused}
					<span class="text-xs font-medium text-yellow-400">Queue paused</span>
				{:else if data.scoped && imports?.some((entry) => entry.status === "Needs an administrator")}
					<span class="text-xs font-medium text-red-400">Needs an administrator</span>
				{:else if data.mappingReviews?.length || (data.scoped && batch.reconciliationRequiredCount > 0)}
					<span class="text-xs font-medium text-orange-400">Needs review</span>
				{:else if controller.isActive}
					<span class="inline-flex items-center gap-1.5 text-xs font-medium text-green-400">
						<span class="relative flex h-2 w-2" aria-hidden="true">
							<span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-40 motion-reduce:animate-none"></span>
							<span class="relative inline-flex h-2 w-2 rounded-full bg-green-400"></span>
						</span>
						In Progress
					</span>
				{:else if heldCount > 0}
					<span class="text-xs font-medium text-orange-300">{STATE_LABELS.awaiting_verification}</span>
				{:else}
					<span class="inline-flex items-center gap-1 rounded-full bg-gray-500/15 px-2.5 py-0.5 text-xs font-medium text-gray-400">
						<Octicon name="check-circle" size={12} />Complete
					</span>
				{/if}
			</div>
			<div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-500">
				<span class="inline-flex items-center gap-1.5">
					<Octicon name="repo" size={12} />
					<strong class="font-semibold tabular-nums text-gray-200">{batch.totalCount}</strong>
					{batch.totalCount === 1 ? "repository" : "repositories"}
					{#if imports && (!data.scoped || groupedMembers.size === batch.totalCount)} in {imports.length} {imports.length === 1 ? "import" : "imports"}{/if}
				</span>
				<time datetime={batch.startedAt} class="inline-flex items-center gap-1.5">
					<Octicon name="clock" size={12} />Started {formatDateTime(batch.startedAt)}
				</time>
			</div>
			<div class="mt-2 text-sm text-gray-400">
				<span class="inline-flex items-center gap-1.5" title="{sourcePlatform.displayName} to {targetPlatform.displayName}">
					<Octicon name={sourcePlatform.icon} size={12} />{sourcePlatform.label}
					<Octicon name="arrow-right" size={12} class="text-gray-600" />
					<Octicon name={targetPlatform.icon} size={12} />{targetPlatform.label}
				</span>
				{#if focusedImports?.every((entry) => entry.targetOrganization === focusedImports[0]?.targetOrganization)}
					<span class="ml-2 font-mono text-xs text-gray-300 [overflow-wrap:anywhere]">{focusedImports[0]?.targetOrganization}</span>
				{/if}
			</div>
		</div>
		{#if !controller.scoped && batch.targetPlatform === "ghec"}
			<div class="flex flex-wrap items-center gap-x-4 gap-y-2">
				<MigrationRouteStatus routes={[batch]} />
			</div>
		{/if}
	</header>

	<section aria-labelledby="batch-progress-title" class="border-y border-[var(--workbench-rule)] py-3">
		<div class="flex items-center justify-between gap-4">
			<h2 id="batch-progress-title" class="flex items-center gap-2 text-sm font-semibold text-gray-200"><Octicon name="pulse" size={16} class="text-gray-400" />Batch progress</h2>
			<strong class="text-sm tabular-nums text-gray-100">{controller.percentComplete}%</strong>
		</div>
		{#if showQueuePaused}
			<p class="mt-2 text-sm text-yellow-400">
				Queued repositories in this batch are waiting.
				{#if hasRunnerAction}
					Review the saved runner release below to let later imports proceed when eligible.
				{:else}
					{#if batch.reconciliationRequiredCount > 0}Review the migrations marked for reconciliation and confirm they are safe to restart.{/if}
					Restart failed migrations to resume this batch.
				{/if}
			</p>
		{:else if wait}
			<p role="status" class="mt-2 text-sm text-gray-300">
				{#if wait.reason === "unconfirmed"}
					<strong class="text-yellow-400">Waiting for appliance verification.</strong>
					An earlier operation may still be running. This import will start when the appliance is available.
				{:else}
					<strong class="text-gray-100">Waiting for the appliance.</strong>
					This import starts automatically when the appliance is available.
				{/if}
				{#if wait.batchId}
					<a class="text-blue-400 underline" href={`/migrate/batches/${encodeURIComponent(wait.batchId)}`}>View blocking batch</a>
				{:else if wait.importNumber}
					See import {wait.importNumber}.
				{/if}
			</p>
		{/if}
		<div
			class="mt-2 h-2 overflow-hidden rounded-full bg-gray-800"
			role="progressbar"
			aria-label="Batch progress"
			aria-valuemin="0"
			aria-valuemax="100"
			aria-valuenow={controller.percentComplete}
		>
			<div class="h-full rounded-full bg-green-500" style:width={`${controller.percentComplete}%`}></div>
		</div>
		<div class="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
			<div class="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs tabular-nums">
				<span class="text-gray-400"><strong class="text-gray-200">{controller.resolvedCount}</strong> of {batch.totalCount} resolved</span>
				{#if batch.succeededCount > 0}<span class="inline-flex items-center gap-1.5 text-green-400"><Octicon name="check-circle-fill" size={12} /><strong>{batch.succeededCount}</strong> succeeded</span>{/if}
				{#if batch.runningCount > 0}<span class="inline-flex items-center gap-1.5 text-green-400"><Octicon name="sync" size={12} /><strong>{batch.runningCount}</strong> running</span>{/if}
				{#if batch.cancellingCount > 0}<span class="inline-flex items-center gap-1.5 text-cyan-400"><Octicon name="stop" size={12} /><strong>{batch.cancellingCount}</strong> {STATE_LABELS.cancelling.toLowerCase()}</span>{/if}
				{#if batch.pendingCount > 0}<span class="inline-flex items-center gap-1.5 text-yellow-400"><Octicon name="clock" size={12} /><strong>{batch.pendingCount}</strong> {STATE_LABELS.pending.toLowerCase()}</span>{/if}
				{#if batch.queuedCount > 0}<span class="inline-flex items-center gap-1.5 text-violet-400"><Octicon name="hourglass" size={12} /><strong>{batch.queuedCount}</strong> {STATE_LABELS.queued.toLowerCase()}</span>{/if}
				{#if heldCount > 0}<span class="inline-flex items-center gap-1.5 text-orange-300"><Octicon name="hourglass" size={12} /><strong>{heldCount}</strong> awaiting verification</span>{/if}
				{#if batch.failedCount > 0}<span class="inline-flex items-center gap-1.5 text-red-400"><Octicon name="x-circle-fill" size={12} /><strong>{batch.failedCount}</strong> failed</span>{/if}
				{#if batch.cancelledCount > 0}<span class="inline-flex items-center gap-1.5 text-gray-400"><Octicon name="skip" size={12} /><strong>{batch.cancelledCount}</strong> cancelled</span>{/if}
				{#if batch.reconciliationRequiredCount > 0}<span class="inline-flex items-center gap-1.5 text-orange-400"><Octicon name="alert" size={12} /><strong>{batch.reconciliationRequiredCount}</strong> review required</span>{/if}
			</div>

			{#if !imports && controller.showsActions}
				<div class="flex shrink-0 flex-wrap items-center gap-2">
					{#if restartableCount > 0}
						<button type="button" onclick={() => controller.openRestart()} class="batch-action batch-action-default"><Octicon name="sync" size={16} />{controller.restartLabel}</button>
					{/if}
					{#if controller.isActive}
						<CompactButton aria-haspopup="dialog" aria-expanded={controller.cancel.open} onclick={() => controller.openCancel()}>Cancel all</CompactButton>
					{/if}
				</div>
			{/if}
		</div>
	</section>

	{#if form?.reviewError}<p role="alert" class="text-sm text-red-300">{form.reviewError}</p>{/if}
	{#if form?.queued}<p role="status" class="text-sm text-gray-300">Import queued.</p>{/if}
	{#if data.mappingReviews?.length}
		<section aria-label="Imports needing mapping review" class="space-y-2">
			<h2 class="text-lg font-semibold text-gray-100">Imports needing mapping review</h2>
			{#each data.mappingReviews as entry (entry.number)}
				<ImportCard {entry} />
			{/each}
		</section>
	{/if}
	{#if focusedImports && selectedEntry}
		<section aria-labelledby="batch-imports-title" class="overflow-hidden rounded-lg border border-[var(--workbench-rule)]">
			<h2 id="batch-imports-title" class="flex items-center gap-2 border-b border-[var(--workbench-rule)] bg-[var(--workbench-surface)] px-4 py-3 text-base font-semibold"><Octicon name="stack" size={16} class="text-gray-400" />Imports</h2>
			<div class="grid min-w-0 md:grid-cols-[13rem_minmax(0,1fr)]">
				<fieldset class="min-w-0 border-b border-[var(--workbench-rule)] md:border-r md:border-b-0">
					<legend class="sr-only">Choose an import</legend>
					<div class="flex flex-wrap gap-1 p-2 md:flex-col">
						{#each focusedImports as entry (entry.number)}
							<button type="button" aria-pressed={entry.number === selectedEntry.number}
								onclick={() => (selectedImport = { batchId: batch.id, number: entry.number })}
								class="rounded-md border border-transparent px-3 py-2 text-left hover:bg-[var(--workbench-control-hover)] aria-pressed:border-[var(--workbench-path-border)] aria-pressed:bg-[var(--workbench-path-muted)]">
								<span class="flex items-center gap-1.5 text-sm font-semibold">
									<Octicon name={entry.status === "Succeeded" ? "check-circle" : entry.status === "Running" ? "sync" : "clock"} size={12}
										class={entry.status === "Succeeded" ? "text-green-400" : entry.status === "Running" ? "text-blue-400" : "text-gray-400"} />
									Import {entry.number}
								</span>
								<span class="text-xs {entry.status === "Succeeded" ? "text-green-400" : entry.status === "Running" ? "text-blue-400" : "text-gray-400"}">{entry.status}</span>
								<span class="text-xs text-gray-400"> · {entry.repositories.length} {entry.repositories.length === 1 ? "repo" : "repos"}</span>
							</button>
						{/each}
					</div>
				</fieldset>
				{#key `${batch.id}/${selectedEntry.number}`}
					<ImportCard entry={selectedEntry} scoped={data.scoped} verification={data.verificationReviews?.[selectedEntry.repositories[0]?.migrationId ?? ""]} focused />
				{/key}
			</div>
		</section>
	{:else if imports}
		{#key batch.id}
			<section aria-labelledby="batch-imports-title" class="space-y-2">
				<h2 id="batch-imports-title" class="mb-3 text-lg font-semibold text-gray-100">Imports</h2>
				{#each imports as entry (entry.number)}
					<ImportCard {entry} scoped={data.scoped} verification={data.verificationReviews?.[entry.repositories[0]?.migrationId ?? ""]} />
				{/each}
			</section>
		{/key}
	{/if}
	{#if !imports || groupedMembers.size < batch.totalCount}
		<section aria-labelledby="batch-repositories-title">
			<div class="mb-3 flex flex-wrap items-center justify-between gap-2">
				<h2 id="batch-repositories-title" class="flex items-center gap-2 text-lg font-semibold text-gray-100"><Octicon name="repo" size={16} />Repository migrations</h2>
				<span class="text-xs text-gray-500">{migrationsResult.total.toLocaleString()} total</span>
			</div>
			<div class="space-y-3">
				{#each controller.sortedMigrations.filter((row) => !imports || !groupedMembers.has(row.id)) as migration (migration.id)}
					{@const runnerReview = data.runnerReviews?.[migration.id]}
					{@const receipt = data.verificationReviews?.[migration.id]}
					<div>
						<MigrationCard migration={migration} live={liveById[migration.id]} now={controller.now} grouped={!!runnerReview} />
						{#if receipt}<VerificationReview id={migration.id} review={receipt} />{/if}
						{#if runnerReview}
							<div class="space-y-2 border-b border-gray-700 bg-red-500/10 px-4 py-3 text-sm [overflow-wrap:anywhere]">
								<p class="font-semibold text-red-300">Needs an administrator</p>
								<RunnerReleaseReview {runnerReview} repositories={[{
									migrationId: migration.id,
									source: `${migration.sourceOrg}/${migration.sourceRepo}`,
									target: `${migration.targetOrg}/${migration.targetRepo}`,
								}]} />
							</div>
						{/if}
					</div>
				{:else}
					<div class="rounded-md border border-gray-700 bg-gray-900 px-5 py-10 text-center text-sm text-gray-500">No migrations on this page.</div>
				{/each}
			</div>
			<Pagination page={migrationsResult.page} totalPages={migrationsResult.totalPages} total={migrationsResult.total} limit={migrationsResult.limit} onPageChange={(nextPage) => controller.goToPage(nextPage)} />
		</section>
	{/if}

	<div class="flex justify-center">
		<CompactButton href="/migrate">Back to dashboard</CompactButton>
	</div>
</div>

<MigrationForm
	bind:open={controller.restart.open}
	form={controller.restartForm}
	submitting={controller.restart.submitting}
	error={controller.restart.error}
	title="Restart Failed Migrations"
	submitLabel={controller.restartSubmitLabel}
	sourceProvider={data.sourceProvider}
	productionLockText="Source repositories will be locked during migration and archived after success."
	directPassthroughLabel="Direct transfer (skip download/upload)"
	sslVerifyLabel="Skip SSL verification (self-signed certs)"
	policy={data.visibility}
	batch
	onsubmit={(event) => controller.submitRestart(event)}
>
	{#snippet info()}
		<div class="rounded-md border border-gray-700/50 bg-gray-800/50 px-4 py-3 text-sm text-gray-300">
			Restarting <strong class="text-gray-50">{restartableCount}</strong> failed or cancelled {controller.restartSummaryNoun} in this batch.
			{#if controller.restartForm.state.useSavedOptions && data.savedInsecureSourceTls}<p class="mt-1 text-amber-300">Saved options disable source TLS certificate verification for one or more migrations.</p>{/if}
		</div>
		{#if controller.restartResult}
			<div class="rounded-md border border-green-500/30 bg-green-500/10 px-4 py-3 text-sm text-green-400">
				<p>{controller.restartResult.restarted} migration(s) restarted successfully.</p>
				{#if controller.restartResult.errors.length > 0}
					<p class="mt-1 text-red-400">{controller.restartResult.errors.length} failed:</p>
					<ul class="mt-1 list-inside list-disc text-xs text-red-300">
						{#each controller.restartResult.errors as resultError (resultError.id)}
							<li>{resultError.id}: {resultError.error}</li>
						{/each}
					</ul>
				{/if}
			</div>
		{/if}
	{/snippet}
</MigrationForm>

<ConfirmDialog
	bind:open={controller.cancel.open}
	title="Cancel active migrations?"
	confirmPhrase="cancel"
	caseSensitive={false}
	submitLabel={controller.cancelSubmitLabel}
	submitting={controller.cancel.submitting}
	error={controller.cancel.error}
	inputId="batch-cancel-confirm"
	onConfirm={() => controller.confirmCancelAll()}
>
	{#snippet body()}
		<p class="text-sm text-gray-300">
			This will cancel <strong class="text-gray-50">{activeCount}</strong> active {controller.activeMigrationNoun} in this batch. Completed migrations are not affected.
		</p>
	{/snippet}
</ConfirmDialog>

<style>
	.batch-action {
		display: inline-flex;
		height: 2rem;
		align-items: center;
		justify-content: center;
		gap: 0.375rem;
		padding-inline: 0.75rem;
		border: 1px solid;
		border-radius: 0.375rem;
		box-shadow: var(--button-default-shadow-resting);
		font-size: 0.875rem;
		font-weight: 600;
		white-space: nowrap;
	}

	.batch-action:focus-visible {
		outline: 2px solid var(--fgColor-accent);
		outline-offset: 2px;
	}

	.batch-action-default {
		border-color: var(--button-default-borderColor-rest);
		background: var(--button-default-bgColor-rest);
		color: var(--button-default-fgColor-rest);
	}

	.batch-action-default:hover {
		background: var(--button-default-bgColor-hover);
	}

	.batch-action-default:active {
		background: var(--button-default-bgColor-active);
	}

</style>
