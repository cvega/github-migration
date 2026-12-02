<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import MembershipScopes from "$lib/components/profile/MembershipScopes.svelte";
	import type { UsedIconName } from "$lib/icons.generated";
	import { deriveCutoverChecks } from "$lib/profile/cutover-checks";
	import type { ProfileInventoryMetricKey, ProfileInventorySummary, ProfilePlanRepo } from "$lib/profile/types";
	import { GITLAB_PROFILE_METRIC_CARDS } from "$lib/source/gitlab-metrics";
	import type { IdentityCounts, NumericObservation } from "$lib/source/types";

	const VISIBILITIES = ["private", "internal", "public"] as const;
	const GITLAB_CLEAR_CHECKS = 9;
	const UNAVAILABLE = { kind: "unavailable", reason: "not-reported" } as const;
	interface MetricTile {
		key: ProfileInventoryMetricKey | "pullMirrors";
		label: string;
		icon: UsedIconName;
		position: number;
	}
	const PROFILE_METRIC_TILES = [
		...GITLAB_PROFILE_METRIC_CARDS,
		{ key: "pullRequests", label: "Pull requests", icon: "git-pull-request", position: 1.5 },
		{ key: "pullMirrors", label: "Pull mirrors", icon: "sync", position: 17.5 },
		{ key: "forks", label: "Forks", icon: "repo-forked", position: 6 },
	] satisfies MetricTile[];
	PROFILE_METRIC_TILES.sort((left, right) => left.position - right.position);
	let {
		providerName,
		bitbucket = false,
		cutoverChecks = false,
		profileId,
		running,
		progress,
		repositories = [],
		summary,
	}: {
		providerName: string;
		bitbucket?: boolean;
		cutoverChecks?: boolean;
		profileId?: string;
		running: boolean;
		progress: { discovered: number; page: number } | null;
		repositories?: ProfilePlanRepo[];
		summary: ProfileInventorySummary | null;
	} = $props();
	function formatBytes(bytes: number): string {
		if (bytes === 0) return "0 B";
		const units = ["B", "KiB", "MiB", "GiB", "TiB"];
		const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
		const value = bytes / 1024 ** unit;
		return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
	}

	function formatObservation(
		observation: NumericObservation,
		format: (value: number) => string = (value) => value.toLocaleString(),
	): string {
		if (observation.kind === "unavailable") return "Unavailable";
		const value = format(observation.value);
		return observation.kind === "at-least" ? `At least ${value}` : value;
	}
	const storageTiles = $derived(
		summary
			? [
					{ label: "Repository data", value: summary.storage.repositorySizeBytes, icon: "repo" },
					...(bitbucket ? [] : [
					{ label: "Total storage", value: summary.storage.storageSizeBytes, icon: "database" },
					{ label: "LFS objects", value: summary.storage.lfsObjectsSizeBytes, icon: "file-binary" },
					{ label: "Packages", value: summary.storage.packagesSizeBytes, icon: "package" },
					{ label: "Wikis", value: summary.storage.wikiSizeBytes, icon: "book" },
					{ label: "Job artifacts", value: summary.storage.jobArtifactsSizeBytes, icon: "package" },
					{ label: "Pipeline artifacts", value: summary.storage.pipelineArtifactsSizeBytes, icon: "package" },
					{ label: "Snippets", value: summary.storage.snippetsSizeBytes, icon: "file-binary" },
					{ label: "Container registry", value: summary.storage.containerRegistrySizeBytes, icon: "database" },
					] as const),
					{ label: bitbucket ? "Attachments" : "Uploads", value: summary.storage.uploadsSizeBytes, icon: "upload" },
				] satisfies Array<{ label: string; value: NumericObservation; icon: UsedIconName }>
			: [],
	);
	const gitLabCutover = $derived(cutoverChecks && !bitbucket);
	const profileMetricTiles = $derived(summary ? PROFILE_METRIC_TILES.flatMap((tile) => {
		const value = tile.key === "pullMirrors" ? (gitLabCutover ? summary.pullMirrorProjects ?? UNAVAILABLE : null) : summary.metrics?.[tile.key];
		return value ? [{ ...tile, value }] : [];
	}) : []);
	const cutover = $derived(cutoverChecks && summary ? deriveCutoverChecks(summary, bitbucket) : null);
	const lfsRow = $derived(cutover?.attention.find(({ id }) => id === "git-lfs"));
	const lfsHref = $derived(profileId ? `/api/profile/${encodeURIComponent(profileId)}?view=lfs` : undefined);
	const toCheck = $derived(cutover?.attention.filter(({ tone }) => tone === "check").length ?? 0);
	const clear = $derived(new Intl.ListFormat("en", { style: "long" }).format(cutover?.clear ?? []));
	let membershipOpen = $state(false);
	let membershipButton = $state<HTMLButtonElement>();
	const membershipId = $props.id();
</script>

{#snippet identityTotals(counts: IdentityCounts | undefined)}
	<span>People: {counts ? formatObservation(counts.people) : "Unavailable"}</span>
	<span>Teams: {counts ? formatObservation(counts.teams) : "Unavailable"}</span>
{/snippet}

<section class="space-y-6" aria-label={`${providerName} source profile`}>
	{#if running}
		<div class="flex items-center gap-3 rounded-md border border-blue-500/25 bg-blue-500/10 p-4 text-sm text-blue-200" role="status" aria-live="polite">
			<Octicon name="sync" size={16} class="shrink-0 animate-spin" />
			<div>
				<p class="font-medium">Discovering {providerName} projects</p>
				<p class="mt-0.5 text-xs text-blue-200/70">
					{#if progress}
						{progress.discovered.toLocaleString()} discovered through page {progress.page.toLocaleString()}
					{:else}
						Waiting for source projects...
					{/if}
				</p>
			</div>
		</div>
	{/if}

	{#if summary}
		<div class="grid grid-cols-2 gap-3 {bitbucket ? 'sm:grid-cols-4' : 'sm:grid-cols-3 lg:grid-cols-5'}">
			{#each [
				{ label: bitbucket ? "Repositories discovered" : "Projects discovered", value: formatObservation(summary.projectCount) },
				...VISIBILITIES.filter((visibility) => !bitbucket || visibility !== "internal")
					.map((label) => ({ label, value: summary?.visibility[label].toLocaleString() })),
				{ label: "Archived", value: summary.archivedProjects.toLocaleString(), warning: summary.archivedProjects > 0 },
			] as tile (tile.label)}
				<div class="rounded-lg border border-gray-700 bg-gray-900 p-4">
					<div class="text-2xl font-semibold {tile.warning ? "text-amber-400" : "text-gray-50"}">{tile.value}</div>
					<div class="mt-1 text-xs text-gray-400 first-letter:uppercase">{tile.label}</div>
				</div>
			{/each}
		</div>

		{#if !cutoverChecks}
			<section aria-label="People and teams" class="space-y-2">
				<h2 class="text-lg font-semibold text-gray-300">People and teams</h2>
				<div class="flex flex-wrap gap-x-4 text-sm text-gray-300">
					<span>Distinct across repositories</span>
					{@render identityTotals(summary.identityCounts)}
				</div>
				{#if summary.identityCounts && repositories.length}
					<details class="text-sm text-gray-400">
						<summary class="cursor-pointer">Counts by repository</summary>
						<ul class="mt-2 divide-y divide-gray-700">
							{#each repositories as repo (repo.nameWithOwner)}
								<li class="flex flex-wrap gap-x-4 py-2">
									<span class="min-w-0 break-all font-mono text-gray-300">{repo.nameWithOwner}</span>
									{@render identityTotals(repo.identityCounts)}
								</li>
							{/each}
						</ul>
						{#if repositories.length < summary.projectsCaptured}
							<p>Showing {repositories.length} of {summary.projectsCaptured} repositories.</p>
						{/if}
					</details>
				{/if}
			</section>
		{/if}
		{#if gitLabCutover || profileMetricTiles.length > 0}
			<section>
				<h2 class="mb-3 flex items-center gap-2 text-lg font-semibold text-gray-300"><Octicon name="repo" size={16} />Repository contents</h2>
				<div class="grid grid-cols-2 gap-3 sm:grid-cols-3 {bitbucket ? 'lg:grid-cols-5' : 'lg:grid-cols-6'}">
					{#each profileMetricTiles as tile (tile.label)}
						{@const notChecked = gitLabCutover && (tile.key === "approvalRules" || tile.key === "pullMirrors") && tile.value.kind === "unavailable"}
						<div class="rounded-lg border bg-gray-900 p-4 {notChecked ? "border-amber-500" : "border-gray-700"}">
							{#if gitLabCutover && tile.key === "members"}
								<div class="text-lg font-semibold text-gray-50">{summary.membershipScopes ? `${summary.membershipScopes.length + (summary.membershipScopesOmitted ?? 0)} scopes` : "Unavailable"}</div>
								<div class="mt-1 text-xs text-gray-400">
									Membership{#if summary.membershipScopes?.length} · <button type="button" class="text-blue-400 hover:underline" aria-label={membershipOpen ? "Hide membership scopes" : "View membership scopes"} aria-expanded={membershipOpen} aria-controls={membershipOpen ? membershipId : undefined} bind:this={membershipButton} onclick={() => (membershipOpen = !membershipOpen)}>{membershipOpen ? "Hide" : "View"}</button>{/if}
								</div>
							{:else}
								<div class="text-lg font-semibold {notChecked ? "text-amber-400" : "text-gray-50"}">{notChecked ? "Not checked" : tile.key === "members" ? "Per scope" : formatObservation(tile.value)}</div>
								<div class="mt-1 flex items-center gap-1.5 text-xs text-gray-400"><Octicon name={tile.icon} size={12} class="shrink-0 text-gray-500" />{tile.label}</div>
							{/if}
							{#if tile.key === "containerRegistry" && summary.containerRegistryTags}
								{@const tags = summary.containerRegistryTags}
								<div class="mt-1 text-xs text-gray-400">Container tags: {formatObservation(tags)}{#if tags.kind === "unavailable"} ({tags.reason}){/if}</div>
							{/if}
						</div>
					{/each}
				</div>
				{#if membershipOpen && summary.membershipScopes}
					<div id={membershipId} class="mt-3">
						<MembershipScopes scopes={summary.membershipScopes} omitted={summary.membershipScopesOmitted} onclose={() => {
							membershipOpen = false;
							membershipButton?.focus();
						}} />
					</div>
				{/if}
			</section>
		{/if}

		<section>
			<h2 class="mb-3 flex items-center gap-2 text-lg font-semibold text-gray-300"><Octicon name="database" size={16} />Source storage</h2>
			<div class="grid grid-cols-2 gap-3 {bitbucket ? 'sm:grid-cols-3' : 'lg:grid-cols-5'}">
			{#if bitbucket && summary.projectsCaptured === 0}
					<p class="col-span-full text-sm text-gray-400">No captured repositories to size.</p>
			{:else if bitbucket && storageTiles.every((tile) => tile.value.kind === "unavailable")}
					{@const repo = summary.storage.repositorySizeBytes}
					<p class="col-span-full text-sm text-gray-400">{repo.kind === "unavailable" && repo.reason === "forbidden" ? "The Bitbucket connection cannot read repository size details." : "This profile has no Bitbucket size details. Run a new profile to request them."}</p>
			{:else}
				{#each storageTiles as tile (tile.label)}
					<div class="rounded-lg border border-gray-700 bg-gray-900 p-4">
						<div class="text-lg font-semibold text-gray-50">{formatObservation(tile.value, formatBytes)}</div>
						<div class="mt-1 flex items-center gap-1.5 text-xs text-gray-400"><Octicon name={tile.icon} size={12} class="text-gray-500" />{tile.label}</div>
						{#if tile.value.kind === "unavailable"}<div class="mt-1 text-xs text-gray-500">{tile.value.reason}</div>{/if}
					</div>
				{/each}
			{/if}
			{#if bitbucket && summary.lfsTracking && summary.projectsCaptured}
				{@const tracking = summary.lfsTracking}
				<div class="col-span-2 rounded-lg border border-gray-700 bg-gray-900 p-4 sm:col-span-1">
					<div class="flex items-center justify-between gap-2">
						<div class="text-lg font-semibold text-gray-50">{tracking.checked ? `${tracking.found} of ${tracking.checked}` : "Not verified"}</div>
						{#if lfsHref && !lfsRow}<a href={lfsHref} download aria-label="Export LFS tracking report (JSON)" title="Export LFS tracking report (JSON)" class="inline-flex items-center gap-1 text-xs text-blue-400 hover:underline"><Octicon name="download" size={12} />Export</a>{/if}
					</div>
					<div class="mt-1 flex items-center gap-1.5 text-xs text-gray-400"><Octicon name="file-binary" size={12} class="text-gray-500" />Repos with LFS tracking rules</div>
					{#if tracking.checked && tracking.checked < summary.projectsCaptured}<div class="mt-1 text-xs text-gray-400">{summary.projectsCaptured - tracking.checked} not verified</div>{/if}
				</div>
			{/if}
			</div>
		</section>
		{#if cutover}
			<section aria-label="Before cutover">
				<div class="mb-3 flex flex-wrap items-baseline justify-between gap-x-4">
					<h2 class="text-lg font-semibold text-gray-300">Before cutover</h2>
					{#if cutover.attention.length}
						<p class="text-xs text-gray-400">{toCheck} to check · {cutover.attention.length - toCheck} to review</p>
					{/if}
				</div>
				<div class="divide-y divide-gray-700 rounded-lg border border-gray-700 bg-gray-900">
					{#each cutover.attention as row (row.id)}
						<div class="flex items-start gap-3 p-4 text-sm">
							<Octicon name={row.tone === "check" ? "alert" : "info"} class="mt-0.5 shrink-0 {row.tone === "check" ? "text-amber-400" : "text-gray-400"}" />
							<div class="min-w-0 flex-1">
								<h3 class="font-semibold text-gray-50">{row.title}</h3>
								<p class="mt-1 text-gray-400">{row.detail}</p>
							</div>
							{#if lfsHref && row === lfsRow}
								<a href={lfsHref} download class="shrink-0 text-blue-400 hover:underline">Export list</a>
							{/if}
						</div>
					{/each}
					{#if clear}
						<p class="flex items-start gap-3 p-4 text-sm text-gray-300">
							<Octicon name="check" class="mt-0.5 shrink-0 text-green-400" />
							<span>{bitbucket ? `No ${clear} found.` : cutover.attention.length || cutover.clear.length < GITLAB_CLEAR_CHECKS ? `Nothing to do for ${clear}.` : `Nothing to check. ${clear[0]?.toUpperCase()}${clear.slice(1)} were all checked.`}</span>
						</p>
					{:else if !cutover.attention.length}
						<p class="p-4 text-sm text-gray-400">Cutover checks are unavailable for this profile.</p>
					{/if}
				</div>
			</section>
		{/if}
	{:else if !running}
		<p class="flex items-center gap-2 text-sm text-gray-400"><Octicon name="info" size={16} class="shrink-0 text-gray-500" />Inventory summary unavailable for this profile.</p>
	{/if}
</section>
