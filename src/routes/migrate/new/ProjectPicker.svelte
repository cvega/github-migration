<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import { formatRepoSize } from "$lib/format";
	import type { BatchProject, BatchProjectRepository } from "$lib/migrate/batch-projects";
	import type { ProjectPickerState } from "./workflow.svelte";

	let { projects, groups, selected, picker, assigned = false, activeRoute, onselect }: {
		projects: BatchProject[];
		groups: boolean;
		selected: string[];
		picker: ProjectPickerState;
		assigned?: boolean;
		activeRoute?: string;
		onselect: (paths: string[], route?: string) => void;
	} = $props();

	const noun = $derived(groups ? "groups" : "projects");
	const matches = $derived(projects.filter(({ namespace }) => includes(namespace, picker.query)));
	const sources = $derived(new Set(projects.map(project => project.assignment?.source)));
	const chosen = $derived(new Set(selected));
	const summaries = $derived(projects.map(project => ({
		project,
		repos: project.assignment?.route !== activeRoute ? [] : project.repositories.filter(repo => chosen.has(repo.path)),
	})).filter(({ repos }) => repos.length > 0));
	const selectedRepos = $derived(summaries.flatMap(({ repos }) => repos));
	const dates = $derived([...new Set(projects.flatMap(({ profiledAt }) => profiledAt ? [
		new Date(profiledAt).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" }),
	] : []))]);

	function includes(value: string, search: string) {
		return value.toLowerCase().includes(search.trim().toLowerCase());
	}

	function size(repos: BatchProjectRepository[]) {
		const known = repos.filter(repo => repo.sizeKb !== null);
		if (!known.length) return "size unavailable";
		const total = known.reduce((sum, repo) => sum + (repo.sizeKb ?? 0), 0);
		const prefix = known.length < repos.length || known.some(repo => repo.lowerBound) ? "≥ " : "";
		return prefix + formatRepoSize(Math.floor(total));
	}

	function unavailableReason(project: BatchProject) {
		const assignment = project.assignment;
		if (!assignment) return "";
		if (!assignment.canMigrate) return "View only: you can profile it but not migrate it.";
		if (activeRoute !== undefined && assignment.route !== activeRoute) {
			return "Different source or destination: start a separate migration for it.";
		}
		return "";
	}

	function select(project: BatchProject, repos: BatchProjectRepository[], checked: boolean) {
		const paths = new Set(repos.map(repo => repo.path));
		onselect(checked ? [...new Set([...selected, ...paths])] : selected.filter(path => !paths.has(path)), project.assignment?.route);
	}

	function toggleProject(namespace: string) {
		picker.open = picker.open === namespace ? "" : namespace;
		picker.repoQuery = "";
		picker.visible = 5;
	}

	function preventSubmit(event: KeyboardEvent) {
		if (event.key === "Enter") event.preventDefault();
	}
</script>

<div class="grid items-start gap-5 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
	<div class="min-w-0">
		<section class="rounded-lg border border-gray-700 bg-gray-900">
			<div class="flex flex-wrap items-center gap-3 px-4 py-2.5">
				<h3 class="text-sm font-semibold">{assigned ? "Assigned" : "Your"} {noun}</h3>
				<input type="search" aria-label={`Search ${noun}`} placeholder={`Search ${noun}`} bind:value={picker.query}
					onkeydown={preventSubmit} data-migration-field="repositoryInput" class="min-h-10 min-w-0 flex-1 rounded-md border border-gray-700 bg-gray-950 px-3 text-sm focus-visible:border-blue-500" />
			</div>
			{#each matches as project (project.assignment?.grantId ?? project.namespace)}
				{@const repos = project.repositories}
				{@const key = project.assignment?.grantId ?? project.namespace}
				{@const reason = unavailableReason(project)}
				{@const count = reason ? 0 : repos.filter(repo => chosen.has(repo.path)).length}
				<div class="flex items-center gap-3 border-t border-gray-700 px-4 py-2">
					<input type="checkbox" aria-label={`Select all repositories in ${project.namespace}${project.assignment ? ` to ${project.assignment.destination} from ${project.assignment.source}` : ""}`}
						disabled={!!reason || !repos.length} checked={repos.length > 0 && count === repos.length}
						indeterminate={count > 0 && count < repos.length}
						onchange={(event) => select(project, repos, event.currentTarget.checked)} class="size-4 shrink-0 accent-blue-600" />
					{#if repos.length && !reason}
						<button type="button" aria-expanded={picker.open === key} onclick={() => toggleProject(key)}
							class="flex min-h-8 min-w-0 flex-1 items-center justify-between gap-2 rounded text-left hover:text-blue-300">
							<span class="min-w-0">
								<span class="block wrap-anywhere font-mono text-sm font-semibold">{project.namespace}</span>
								<span class="block text-[13px] text-gray-400">{count > 0 && count < repos.length ? `${count} of ` : ""}{repos.length} {repos.length === 1 ? "repository" : "repositories"}, {size(repos)}</span>
							</span>
							<Octicon name={picker.open === key ? "chevron-down" : "chevron-right"} size={16} class="shrink-0 text-gray-400" />
						</button>
					{:else}
						<div class="min-w-0 flex-1 text-gray-400">
							<span class="block wrap-anywhere font-mono text-sm">{project.namespace}</span>
							<p class="text-[13px]">{#if reason && project.profiledAt}{repos.length} {repos.length === 1 ? "repository" : "repositories"}, {`${size(repos)} · `}{/if}{reason || (project.profiledAt ? "No repositories in the latest profile." : "Not profiled yet. Profile it to choose its repositories.")}</p>
						</div>
					{/if}
					{#if project.assignment}
						<span class="min-w-0 max-w-[35%] wrap-anywhere text-right text-[13px] text-gray-400">
							{#if sources.size > 1}<span class="block">{project.assignment.source}</span>{/if}
							→ {project.assignment.destination}
						</span>
					{/if}
				</div>
				{#if !reason && picker.open === key && repos.length}
					{@const filtered = repos.filter(repo => includes(repo.path.split("/").at(-1) ?? "", picker.repoQuery))}
					<div class="bg-gray-950/60">
						<div class="flex flex-wrap gap-2 border-t border-gray-700 px-4 py-2">
							<input type="search" aria-label="Search repositories" placeholder="Filter by name" bind:value={() => picker.repoQuery, (value) => { picker.repoQuery = value; picker.visible = 5; }}
								onkeydown={preventSubmit} class="min-h-10 min-w-28 grow basis-36 rounded-md border border-gray-700 bg-gray-950 px-3 text-sm focus-visible:border-blue-500" />
							{#each [true, false] as checked (checked)}
								<button type="button" onclick={() => select(project, filtered, checked)} disabled={!filtered.length}
									class="min-h-10 rounded-md border border-gray-700 bg-gray-800 px-2 text-[13px] hover:bg-gray-700 disabled:opacity-50">{checked ? "Select" : "Clear"} {filtered.length} matching</button>
							{/each}
						</div>
						{#each filtered.slice(0, picker.visible) as repo (repo.path)}
							<label class="flex min-h-10 cursor-pointer items-center gap-3 border-t border-gray-700 px-4 py-2">
								<input type="checkbox" class="size-4 shrink-0 accent-blue-600" checked={chosen.has(repo.path)} onchange={(event) => select(project, [repo], event.currentTarget.checked)} />
								<span class="min-w-0 flex-1 wrap-anywhere font-mono text-sm">{repo.path.split("/").at(-1)}</span>
								<span class="max-w-24 text-right text-[13px] text-gray-400">{size([repo])}</span>
							</label>
						{:else}
							<p class="border-t border-gray-700 px-4 py-2 text-sm text-gray-400">No matching repositories.</p>
						{/each}
						{#if filtered.length > picker.visible}
							<div class="flex flex-wrap items-center gap-x-3 border-t border-gray-700 px-4 py-2 text-[13px] text-gray-400">
								<span>Showing {picker.visible} of {filtered.length} matching.</span>
								<button type="button" class="min-h-8 text-blue-400 hover:underline" onclick={() => (picker.visible += 25)}>Show more</button>
							</div>
						{/if}
					</div>
				{/if}
			{:else}
				<p class="border-t border-gray-700 px-4 py-3 text-sm text-gray-400">{projects.length ? "No matches." : assigned ? "No assigned projects." : "No projects available. Profile a source or paste a list."}</p>
			{/each}
		</section>
		<p class="mt-3 text-[13px] text-gray-400">A whole-project pick uses the repositories listed here.</p>
	</div>

	<aside aria-label="Selected repositories" class="min-w-0 rounded-lg border border-gray-700 bg-gray-900 p-4">
		<h3 class="text-sm font-medium text-gray-400">Selected</h3>
		<div aria-live="polite">
			<p class="mt-1 text-xl font-semibold">{selectedRepos.length} {selectedRepos.length === 1 ? "repository" : "repositories"}</p>
			<p class="mb-2 text-[13px] text-gray-400">from {summaries.length} {summaries.length === 1 ? (groups ? "group" : "project") : noun}{selectedRepos.length ? `, ${size(selectedRepos)}` : ""}</p>
		</div>
		{#each summaries as {project, repos} (project.assignment?.grantId ?? project.namespace)}
			<div class="flex justify-between gap-2 border-t border-gray-700 py-2 text-[13px]">
				<span class="min-w-0 wrap-anywhere font-mono">{project.namespace}</span>
				<span class="shrink-0 text-gray-400">{repos.length === project.repositories.length ? `All ${repos.length}` : `${repos.length} of ${project.repositories.length}`}</span>
			</div>
		{/each}
		{#if summaries[0]?.project.assignment}
			<p class="mt-3 wrap-anywhere text-[13px] text-gray-400">Assigned destination: {summaries[0].project.assignment.destination}</p>
		{/if}
		{#if dates.length}
			<p class="mt-3 text-[13px] text-gray-400">Lists come from each project's latest profile{dates.length === 1 ? ` (${dates[0]})` : ""}. Repositories created since then aren't listed. Profile again to include them.</p>
		{/if}
	</aside>
</div>
