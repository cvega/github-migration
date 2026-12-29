<script lang="ts">
	import { onMount } from "svelte";
	import { enhance } from "$app/forms";
	import { invalidateAll } from "$app/navigation";
	import CompactButton from "$lib/components/CompactButton.svelte";
	import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
	import ErrorDetail from "$lib/components/ErrorDetail.svelte";
	import MigrationForm from "$lib/components/migrate/MigrationForm.svelte";
	import MigrationProgress from "$lib/components/migrate/MigrationProgress.svelte";
	import VerificationReview from "$lib/components/migrate/VerificationReview.svelte";
	import VisibilityField from "$lib/components/migrate/VisibilityField.svelte";
	import Octicon from "$lib/components/Octicon.svelte";
	import { formatDateTime, formatElapsed, formatRepoSize } from "$lib/format";
	import { describeLogEvent } from "$lib/migrate/event-summary";
	import { isGitHubCloud, STATE_ICONS } from "$lib/migrate/migration-display";
	import { pollScopedPage } from "$lib/migrate/scoped-poll";
	import { sourceEditionLabel } from "$lib/source/editions";
	import { MigrationDetailController } from "./detail.svelte";
	import IdentityDecisionsAlert from "./IdentityDecisionsAlert.svelte";

	let { data, form } = $props();
	const detail = new MigrationDetailController({
		getData: () => data,
		getForm: () => form,
		invalidateAll,
		watchScopedPage: pollScopedPage,
	});
	const migration = $derived(detail.migration);
	const stateMeta = $derived(detail.stateMeta);
	const source = $derived(sourceEditionLabel(migration.sourceProvider, migration.sourceApiUrl));
	const sourcePlatform = $derived(detail.sourcePlatform);
	const targetPlatform = $derived(detail.targetPlatform);

	$effect(() => detail.followMigration());
	$effect(() => detail.applyStreamedEvents());
	onMount(() => detail.mount());
</script>

<div class="space-y-6">
	<section
		class="min-w-0 border-b border-gray-700 pb-5"
		aria-labelledby="migration-route-heading"
	>
		<nav aria-label="Breadcrumb" class="mb-2">
			<a href="/migrate" class="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-blue-400">
				<Octicon name="chevron-left" size={16} />All migrations
			</a>
		</nav>
		<div class="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
			<div class="min-w-0">
				<h1 id="migration-route-heading" class="flex min-w-0 flex-col gap-1 text-xl text-gray-100 sm:flex-row sm:flex-wrap sm:items-center sm:gap-2">
					<a href={detail.sourceRepoUrl} target="_blank" rel="noopener" class="min-w-0 break-all hover:text-blue-400 hover:underline">
						<span class="font-normal text-gray-400">{migration.sourceOrg}/</span><span class="font-semibold">{migration.sourceRepo}</span>
					</a>
					<span class="flex min-w-0 items-start gap-2">
						<span class="sr-only"> to </span>
						<Octicon name="arrow-right" size={16} class="mt-1 shrink-0 text-gray-600" />
						<a href={detail.targetRepoUrl} target="_blank" rel="noopener" class="min-w-0 break-all hover:text-blue-400 hover:underline">
							<span class="font-normal text-gray-400">{migration.targetOrg}/</span><span class="font-semibold text-gray-300">{migration.targetRepo}</span>
						</a>
					</span>
				</h1>
				<div class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-500">
					<span class="inline-flex items-center gap-1.5 font-medium {stateMeta.text}">
						{#if stateMeta.pulse}
							<span class="relative flex h-2 w-2" aria-hidden="true">
								<span class="absolute inline-flex h-full w-full animate-ping rounded-full {stateMeta.dot} opacity-40"></span>
								<span class="relative inline-flex h-2 w-2 rounded-full {stateMeta.dot}"></span>
							</span>
						{:else}
							<Octicon name={STATE_ICONS[migration.state]} size={12} />
						{/if}
						{data.archiveReview ? "Needs review" : detail.statusLabel}
					</span>
					<span class="inline-flex items-center gap-1"><Octicon name="clock" size={12} />Started {formatDateTime(migration.startedAt)}</span>
					<span class="inline-flex items-center gap-1"><Octicon name="stopwatch" size={12} />{formatElapsed(migration.elapsedSeconds)}</span>
					<span class="inline-flex items-center gap-1" title="{source.label} to {targetPlatform.displayName}">
						<Octicon name={sourcePlatform.icon} size={16} />{source.label}
						<Octicon name="arrow-right" size={12} class="text-gray-600" />
						<Octicon name={targetPlatform.icon} size={16} />{targetPlatform.label}
					</span>
					<span class="break-all font-mono">{source.host}</span>
					{#if migration.sourceSizeKb != null}<span>{formatRepoSize(migration.sourceSizeKb)}</span>{/if}
					{#if migration.warningsCount > 0}<span class="text-yellow-400">{migration.warningsCount} warnings</span>{/if}
					{#if migration.batchId}<a href="/migrate/batches/{migration.batchId}" class="text-blue-400 hover:underline">View batch</a>{/if}
				</div>
				{#if detail.decisionsNeeded}
					<p class="mt-3 text-sm text-gray-300">Nothing was imported. The prepared archive is kept on GHES.</p>
				{/if}
				{#if detail.waitingForReview}
					<p class="mt-3 text-sm text-gray-300">GHES work is waiting for administrator review.
						{#each detail.reviewBlockers as id (id)}
							<a class="block w-fit max-w-full text-blue-400 hover:underline" href="/migrate/{id}">Review migration <span class="break-all">{id}</span></a>
						{/each}
					</p>
				{/if}
			</div>
			<div class="flex shrink-0 flex-wrap items-center gap-2">
				{#if migration.githubMigrationId}
					<button
						type="button"
						onclick={() => detail.copyMigrationId()}
						aria-label={detail.copiedId ? "Migration ID copied" : "Copy migration ID"}
						title={detail.copiedId ? "Copied" : "Copy migration ID"}
						class="inline-flex h-8 w-8 items-center justify-center rounded-md border border-gray-700 bg-gray-900 text-gray-400 transition-colors hover:border-gray-600 hover:bg-gray-800 hover:text-gray-100 focus-visible:outline-2 focus-visible:outline-blue-500"
					>
						<Octicon name={detail.copiedId ? "check" : "copy"} size={16} />
					</button>
				{/if}
				{#if detail.primaryAction === "cancel"}
					<CompactButton
						aria-haspopup="dialog"
						aria-expanded={detail.cancel.open}
						onclick={() => detail.cancel.show()}
						aria-label="Cancel migration">Cancel</CompactButton>
				{:else if detail.primaryAction === "review" && !data.archiveReview}
					<CompactButton
						aria-label="Review remote status"
						aria-haspopup="dialog"
						aria-expanded={detail.reconciliation.open}
						onclick={() => detail.reconciliation.show()}>Review status</CompactButton>
				{:else if detail.primaryAction === "restart"}
					{#if detail.decisionsNeeded}
						<CompactButton href={detail.mappingsUrl}>Open in Mappings</CompactButton>
					{/if}
					<CompactButton
						aria-haspopup="dialog"
						aria-expanded={detail.restart.open}
						onclick={() => detail.openRestart()}>{detail.decisionsNeeded ? "Restart from mapping" : "Restart"}</CompactButton>
				{:else if detail.decisionsNeeded}
					<CompactButton href={detail.mappingsUrl}>Open in Mappings</CompactButton>
				{/if}
			</div>
		</div>
	</section>

	{#if data.verification}
		{#key migration.id}
			<VerificationReview id={migration.id} review={data.verification} />
		{/key}
	{/if}

	{#if data.archiveReview}
		<section aria-label="Archive identity decisions" class="space-y-3 rounded-md border border-amber-700 p-4 text-sm">
			<p class="break-words">{data.archiveReview.message}</p>
			<form method="POST" action="?/continueImport" use:enhance class="flex flex-wrap gap-2">
				{#if !data.scoped && data.archiveReview.label}
					<CompactButton href={detail.mappingsUrl}>{data.archiveReview.label}</CompactButton>
				{/if}
				<button class="compact-neutral-action disabled:opacity-50" type="submit" disabled={!data.archiveReview.ready}>Continue import</button>
			</form>
			{#if form?.reviewError}<p role="alert">{form.reviewError}</p>{/if}
		</section>
	{/if}

	{#if detail.decisionsNeeded}
		<IdentityDecisionsAlert decisions={detail.decisionsNeeded} lines={detail.decisionLines} />
	{/if}

	<div class="grid gap-6 lg:grid-cols-[15rem_minmax(0,1fr)] lg:items-start">
		<aside class="lg:border-r lg:border-gray-700 lg:pr-6">
			{#if data.archiveReview}
				<h2 class="text-sm font-semibold">Migration pipeline</h2>
				<dl class="mt-3 grid grid-cols-2 gap-2 text-sm">
					<dt>Export</dt><dd>Complete</dd>
					<dt>Check</dt><dd>{data.archiveReview.label ? "Needs review" : "Complete"}</dd>
					<dt>Upload</dt><dd>Pending</dd>
				</dl>
			{:else}
			<MigrationProgress
				view="steps"
				currentPhase={detail.displayedPhase}
				handoff={detail.pipelineHandoff}
				failed={migration.state === "failed"}
				active={detail.isActive}
				showComparison={false}
			/>
			{/if}
		</aside>

		<div class="min-w-0 space-y-6">
			{#if detail.isActive && detail.latestProgress}
				<MigrationProgress
					view="activity"
					currentPhase={detail.displayedPhase}
					active
					progress={detail.latestProgress}
					source={detail.progressSourceCounts}
				/>
			{/if}

			<section aria-labelledby="event-log-title">
				<div class="mb-3 flex items-center justify-between gap-3">
					<h2 id="event-log-title" class="flex items-center gap-2 text-lg font-semibold text-gray-200">
						<Octicon name="log" size={16} class="text-gray-500" />Event log
					</h2>
					<div class="flex items-center gap-2">
						<span class="text-xs tabular-nums text-gray-500">{detail.eventLog.length} events</span>
						<a href={`/api/migrate/${migration.id}/events?download=1`} download aria-label={detail.eventLogDownloadLabel} title="{detail.eventLogDownloadLabel} (NDJSON)" class="inline-flex size-7 items-center justify-center rounded-md text-gray-400 hover:bg-gray-800 hover:text-gray-100 focus-visible:outline-2 focus-visible:outline-blue-500">
							<Octicon name="download" size={16} />
						</a>
					</div>
				</div>
				<div class="max-h-128 overflow-y-auto rounded-md border border-gray-700 bg-gray-950">
					{#each detail.eventLog as event, index (event.id ?? index)}
						<div class="grid grid-cols-[minmax(11ch,max-content)_minmax(0,1fr)] gap-3 border-b border-gray-800/70 px-4 py-2 font-mono text-xs last:border-0 hover:bg-gray-900/60">
							<time datetime={event.createdAt} class="whitespace-nowrap tabular-nums text-gray-600">{new Date(event.createdAt).toLocaleTimeString()}</time>
							<span class="min-w-0 wrap-break-word text-gray-300">{describeLogEvent(event)}</span>
						</div>
					{/each}
					{#if detail.eventLog.length === 0}
						<div class="px-4 py-3 text-center text-sm text-gray-500">{detail.eventLogEmptyText}</div>
					{/if}
				</div>
			</section>
	{#if migration.state === "succeeded"}
		<section aria-labelledby="target-contents-title" class="rounded-md border border-gray-700">
			<header class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-gray-700 px-4 py-3">
				<h2 id="target-contents-title" class="flex items-center gap-2 text-lg font-semibold text-gray-200">
					<Octicon name="repo" size={16} class="text-gray-400" />Target repository contents
				</h2>
				{#if detail.displayTargetCounts}
					<span class="text-sm text-gray-400">
						{#if migration.targetCountsObservedAt}
							Observed after migration · <time datetime={migration.targetCountsObservedAt}>{formatDateTime(migration.targetCountsObservedAt)}</time>
						{:else}
							Recorded at completion
						{/if}
					</span>
				{/if}
			</header>
			{#if detail.footerCounts}
				{#if !detail.displayTargetCounts}
					<p class="px-4 py-2 text-sm text-gray-400">Current repository at this path, observed {detail.currentTarget?.observedAt}. Totals at migration completion remain unknown.</p>
				{/if}
				<dl class="divide-y divide-gray-700">
					{#each detail.completionResources as [label, count, icon] (label)}
						<div class="flex items-center justify-between gap-3 px-4 py-2">
							<dt class="flex items-center gap-2 text-sm text-gray-400"><Octicon name={icon} size={16} class="shrink-0" />{label}</dt>
							<dd class="whitespace-nowrap text-right text-lg font-semibold tabular-nums text-gray-100">{count.toLocaleString()}</dd>
						</div>
					{/each}
				</dl>
				<p class="border-t border-gray-700 px-4 py-2 text-sm text-gray-400">Commits count the default branch only.</p>
			{:else}
				<div class="p-4">
				<p class="text-sm text-gray-400">Migration completed, but target resource totals have not been collected.</p>
				{#if !detail.scoped}
				<form method="POST" action="?/refreshCounts" class="mt-3 flex flex-wrap items-center gap-3" use:enhance={detail.enhanceCountsRefresh}>
					<button type="submit" disabled={detail.countsSubmitting} class="h-9 rounded-md border border-gray-600 px-3 text-sm font-medium text-gray-200 hover:bg-gray-800 disabled:opacity-50">
						{detail.countsSubmitting ? "Fetching counts..." : "Fetch counts"}
					</button>
					<p class="text-sm text-gray-400">Shows current counts only. Does not change the migration record.</p>
				</form>
				{/if}
				{#if detail.countsError}
					<p role="alert" class="mt-3 text-sm text-red-400">{detail.countsError}</p>
				{/if}
				</div>
			{/if}
		</section>
	{/if}
		</div>
	</div>

	{#if detail.failureView === "detail" && detail.failureDetail}
		<ErrorDetail detail={detail.failureDetail} {migration} events={detail.eventLog} />
	{:else if detail.failureView === "recorded"}
		<details>
			<summary>Recorded failure</summary>
			<pre class="whitespace-pre-wrap break-words">{migration.failureReason}</pre>
		</details>
	{/if}

	<MigrationProgress
		view="comparison"
		currentPhase={detail.displayedPhase}
		failed={migration.state === "failed"}
		active={detail.isActive}
		progress={detail.latestProgress}
		source={detail.progressSourceCounts}
		target={detail.displayTargetCounts}
		showComparison={migration.state !== "succeeded"}
	/>
</div>

{#if detail.scoped}
<ConfirmDialog bind:open={detail.restart.open} title="Restart migration?" confirmPhrase={detail.reconciliationPhrase}
	submitLabel="Restart migration" submitting={detail.restart.submitting} error={detail.restart.error}
	inputId="restart-confirm" tone="warning" onConfirm={() => void detail.submitRestart()}>
	{#snippet body()}<p>This restarts the migration to {detail.reconciliationPhrase} using the assigned server credentials.</p>
		<VisibilityField policy={data.visibility} bind:value={detail.restartForm.state.targetRepoVisibility} />
	{/snippet}
</ConfirmDialog>
{:else}
<MigrationForm
	bind:open={detail.restart.open}
	form={detail.restartForm}
	policy={data.visibility}
	submitting={detail.restart.submitting}
	error={detail.restart.error}
	title={detail.decisionsNeeded ? "Restart from mapping" : "Restart Migration"}
	submitLabel={detail.decisionsNeeded ? "Restart from mapping" : "Restart Migration"}
	sourceProvider={migration.sourceProvider}
	productionLockText="Source repository will be locked during migration and archived after success."
	onsubmit={(event) => detail.submitRestart(event)}
>
	{#snippet info()}
		<div class="rounded-md border border-gray-700/50 bg-gray-800/50 px-4 py-3 text-sm text-gray-300">
			{migration.sourceOrg}/{migration.sourceRepo} to {migration.targetOrg}/{migration.targetRepo}
			{#if detail.restartForm.state.useSavedOptions && detail.savedInsecureSourceTls}<p class="mt-1 text-amber-300">Saved options disable source TLS certificate verification.</p>{/if}
			{#if !isGitHubCloud(migration.sourceApiUrl)}<p class="mt-1 text-xs text-gray-500">{migration.sourceApiUrl}</p>{/if}
		</div>
	{/snippet}
</MigrationForm>
{/if}

<ConfirmDialog
	bind:open={detail.cancel.open}
	title={data.groupedRepositoryCount ? "Cancel import?" : "Cancel this migration?"}
	confirmPhrase={detail.cancelPhrase}
	submitLabel={data.groupedRepositoryCount ? "Cancel import" : "Cancel Migration"}
	cancelLabel="Keep running"
	submitting={detail.cancel.submitting}
	error={detail.cancel.error}
	inputId="cancel-confirm"
	onConfirm={() => detail.confirmCancel()}
>
	{#snippet body()}
		<p class="text-sm text-gray-300">
			{#if data.groupedRepositoryCount}
				This cancels the whole import ({data.groupedRepositoryCount} {data.groupedRepositoryCount === 1 ? "repository" : "repositories"}).
			{:else}
				This stops the migration of <span class="font-medium text-gray-50">{detail.cancelPhrase}</span>.
				You can restart it afterwards from this page.
			{/if}
		</p>
	{/snippet}
</ConfirmDialog>

<ConfirmDialog
	bind:open={detail.reconciliation.open}
	title="Review remote migration status"
	confirmPhrase={detail.reconciliationPhrase}
	submitLabel="Confirm remote status"
	submitting={detail.reconciliation.submitting}
	error={detail.reconciliation.error}
	inputId="reconciliation-confirm"
	tone="warning"
	onConfirm={() => detail.confirmReconciliation()}
>
	{#snippet body()}
		<div class="space-y-3 text-sm text-gray-300">
			<p class="rounded-md border border-orange-500/30 bg-orange-500/10 px-4 py-3 text-orange-200">
				Verify in GitHub that no migration is active for <span class="break-all font-mono">{detail.reconciliationPhrase}</span>.
			</p>
			<p>Confirm only after checking the destination. {detail.reconciliationOutcome}</p>
		</div>
	{/snippet}
</ConfirmDialog>
