<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import type { PageProps } from "./$types";

	let { data }: PageProps = $props();
	const mapping = $derived(data.mapping);
	const missing = $derived(mapping?.missing ?? 0);
	const allMapped = $derived(mapping?.status === "exact" && !missing);
	const partial = $derived(mapping?.status === "at-least");
	const firstExport = $derived(mapping?.exports.at(0));
	const card = "flex min-w-0 flex-col rounded-lg border bg-gray-900 p-6";
	const open = "inline-flex items-center gap-1 font-medium text-green-400 hover:underline";
</script>

<svelte:head><title>GitHub Migration Toolkit</title></svelte:head>

{#snippet icon(name: "telescope" | "people" | "repo-push", step: number)}
	<div class="mb-4 flex items-start justify-between">
		<div class="flex h-11 w-11 items-center justify-center rounded-lg bg-green-600/15 text-green-400">
			<Octicon {name} size={24} />
		</div>
		<span class="text-xs font-medium text-gray-400">Step {step}</span>
	</div>
{/snippet}

{#snippet openLink(href: string, title: string, label = "Open")}
	<a {href} class={open} aria-label={label === "Open" ? `Open ${title}` : undefined}>
		{label} <Octicon name="arrow-right" size={16} />
	</a>
{/snippet}

<div class="py-6">
	<div class="mb-10 text-center">
		<h1 class="text-2xl font-semibold text-gray-50">Profile, map, and migrate</h1>
		<p class="mx-auto mt-2 max-w-xl text-sm text-gray-400">
			Inventory your sources, match the people in them to GitHub, then move repositories with nothing left to decide.
		</p>
	</div>

	<div class="mx-auto grid max-w-6xl gap-5 md:grid-cols-3">
		<section class={`${card} border-gray-700`} aria-labelledby="home-profile">
			{@render icon("telescope", 1)}
			<h2 id="home-profile" class="text-lg font-semibold text-gray-50">Profile</h2>
			<p class="mt-1.5 flex-1 text-sm text-gray-400">
				Inventory a source: repositories, size, activity, and the people who worked in them.
			</p>
			<div class="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-gray-400">
				<span>{data.profile.sources} {data.profile.sources === 1 ? "source" : "sources"} ·
					{#if data.profile.status === "unavailable"}
						people count unavailable
					{:else}
						{data.profile.status === "at-least" ? "at least " : ""}{data.profile.people} people
					{/if}
				</span>
				{@render openLink("/profile", "Profile")}
			</div>
		</section>

		<section class={`${card} ${missing ? "border-yellow-600" : "border-gray-700"}`} aria-labelledby="home-map">
			{@render icon("people", 2)}
			<h2 id="home-map" class="text-lg font-semibold text-gray-50">Map people</h2>
			<p class="mt-1.5 flex-1 text-sm text-gray-400">
				Match source users and teams to GitHub before you migrate, so imports never stop to ask.
			</p>
			{#if mapping?.status === "unavailable"}
				<p class="mt-5 text-sm text-gray-400">Mapping counts unavailable</p>
			{:else if mapping}
				<div class="mt-5">
					<div class="flex flex-wrap items-center justify-between gap-x-2 text-sm">
						<span id="home-map-progress" class="text-gray-400">
							{#if partial}
								At least <strong class="text-gray-50">{mapping.mapped}</strong> people mapped
							{:else}
								<strong class="text-gray-50">{mapping.mapped}</strong> of {mapping.mapped + missing} people mapped
							{/if}
						</span>
						{#if missing}
							<span class="text-yellow-400">{partial ? "At least " : ""}{missing} to map</span>
						{:else if allMapped}
							<span class="inline-flex items-center gap-1 text-green-400"><Octicon name="check" size={16} /> Done</span>
						{/if}
					</div>
					{#if !partial}
							<progress class="mt-2 block h-1.5 w-full overflow-hidden rounded-full" aria-labelledby="home-map-progress"
							value={mapping.mapped} max={mapping.mapped + missing || 1}></progress>
					{/if}
				</div>
			{:else}
				<p class="mt-5 text-sm text-gray-400">{data.readyToInvite} ready to invite</p>
			{/if}
			{#if data.canExport || (mapping && !missing)}
				<div class="mt-4 flex flex-wrap items-start justify-between gap-2 text-sm text-gray-400">
					{#if mapping && !missing}
						<span>{mapping.teams} {mapping.teams === 1 ? "team" : "teams"} mapped</span>
					{:else if mapping?.exports.length === 1 && firstExport}
						<a class="font-medium text-gray-50 hover:underline" href={firstExport.href} download>Export people to map</a>
					{:else if mapping && mapping.exports.length > 1}
						<details class="min-w-0 max-w-full">
							<summary class="cursor-pointer font-medium text-gray-50">Export people to map</summary>
							<ul class="mt-2 space-y-2">
								{#each mapping.exports as item (item.href)}
									<li class="wrap-anywhere"><a class="text-blue-400 hover:underline" href={item.href} download>{item.label}</a></li>
								{/each}
							</ul>
						</details>
					{/if}
					{#if data.canExport}
						<div class="ml-auto">{@render openLink("/mannequins", "Mappings")}</div>
					{/if}
				</div>
			{/if}
		</section>

		<section class={`${card} border-gray-700`} aria-labelledby="home-migrate">
			{@render icon("repo-push", 3)}
			<h2 id="home-migrate" class="text-lg font-semibold text-gray-50">Migrate</h2>
			<p class="mt-1.5 flex-1 text-sm text-gray-400">
				Run one repository or a batch, with live progress and crash-safe recovery.
			</p>
			{#if missing}
				<p class="mt-5 flex items-start gap-2 text-sm text-yellow-400">
					<Octicon name="alert" size={16} class="mt-0.5 shrink-0" />
					{partial ? "At least " : ""}{missing} people aren't mapped. Runs into GHES stop before import until they are.
				</p>
			{:else if allMapped}
				<p class="mt-5 flex items-start gap-2 text-sm text-green-400">
					<Octicon name="check" size={16} class="mt-0.5 shrink-0" />
					Everyone profiled is mapped.
				</p>
			{:else if mapping}
				<p class="mt-5 text-sm text-gray-400">Mapping readiness is unknown.</p>
			{/if}
			<div class="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-gray-400">
				<span>{data.activeMigrations > 0 ? `${data.activeMigrations} active` : "Ready"}</span>
				{@render openLink("/migrate", "Migrate", missing ? "Open" : "Start a migration")}
			</div>
		</section>
	</div>
</div>

<style>
	progress {
		appearance: none;
		background: var(--color-gray-800);
	}
	progress::-webkit-progress-bar {
		background: var(--color-gray-800);
	}
	progress::-webkit-progress-value {
		border-radius: 999px;
		background: var(--color-green-500);
	}
	progress::-moz-progress-bar {
		border-radius: 999px;
		background: var(--color-green-500);
	}
</style>
