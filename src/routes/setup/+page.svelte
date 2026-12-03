<script lang="ts">
	import {enhance} from "$app/forms";
	import Octicon from "$lib/components/Octicon.svelte";
	import type { SourceEdition } from "$lib/source/editions";

	let { data, form } = $props();
	const canManageOrganizations = $derived(!data.authEnabled || data.currentUser?.role === "admin");
	const readyTargets = $derived(data.targets.filter((target) => target.ready).length);
	const enterprise = $derived(data.targets.find((target) => !target.cloud));
	let helpOpen = $state(false);

	function migrationMethod(cloud: boolean, edition: SourceEdition["id"]) {
		if (!cloud) return "ghe-migrator";
		if (edition === "bitbucket-dc") return "Archive over SFTP, then import";
		if (edition === "github-com" || edition === "ghe-com" || edition === "ghes") {
			return "GitHub Enterprise Importer";
		}
		return "Archive export, then import";
	}
</script>

<svelte:head><title>Setup - GitHub Migration Toolkit</title></svelte:head>

{#snippet hosting(cloud: boolean)}
	<Octicon name={cloud ? "cloud" : "server"} size={16} class="shrink-0 text-gray-400" />
{/snippet}

{#snippet hostingPill(cloud: boolean)}
	<span class="rounded-full border border-gray-700 px-2 text-sm font-normal text-gray-400">
		{cloud ? "Cloud" : "Self-hosted"}
	</span>
{/snippet}

{#snippet facts(host: string, scopeLabel: string, scope: string, label: string, value: string)}
	<dl class="mt-3 grid gap-3 text-sm sm:grid-cols-3">
		<div class="min-w-0"><dt class="text-gray-400">Host</dt><dd class="text-machine mt-0.5 wrap-anywhere">{host}</dd></div>
		<div class="min-w-0"><dt class="text-gray-400">{scopeLabel}</dt><dd class="mt-0.5 wrap-anywhere">{scope}</dd></div>
		<div><dt class="text-gray-400">{label}</dt><dd class="mt-0.5">{value}</dd></div>
	</dl>
{/snippet}

<div class="mx-auto max-w-6xl space-y-10">
	<header class="flex flex-wrap items-end justify-between gap-4 border-b border-gray-700 pb-5">
		<div>
			<h1 class="text-2xl font-semibold text-gray-50">Setup</h1>
			<p class="mt-1 text-sm text-gray-400">Connect the sources you migrate from and the GitHub targets you migrate to.</p>
		</div>
		<div class="flex flex-wrap gap-x-5 gap-y-1 text-sm">
			<span class={data.connectedCount ? "text-green-400" : "text-gray-400"}>{data.connectedCount} of 6 sources connected</span>
			<span class={readyTargets ? "text-green-400" : "text-gray-400"}>{readyTargets} {readyTargets === 1 ? "target" : "targets"} ready</span>
		</div>
	</header>

	<section id="sources" class="space-y-3" aria-labelledby="source-options-heading">
		<div>
			<h2 id="source-options-heading" class="text-lg font-semibold">Sources</h2>
			<p class="mt-1 text-sm text-gray-400">One connection per edition. Set a scope list to limit the organizations, groups, or projects available to the dashboard.</p>
		</div>
		<div class="divide-y divide-gray-700 overflow-hidden rounded-lg border border-gray-700">
			{#each data.groups as group (group.provider)}
				<section class="divide-y divide-gray-700" aria-label={group.name}>
					<h3 class="flex items-center gap-2 bg-gray-900 px-4 py-2.5 text-sm font-semibold">
						<Octicon name={group.icon} class="size-5 shrink-0" />{group.name}
					</h3>
					{#each group.sources as source (source.hosting)}
						<div class="px-4 py-3">
							<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
								<h4 class={["flex flex-wrap items-center gap-2 text-sm font-semibold", { "text-gray-400": !source.connected }]}>
									{@render hosting(source.hosting === "cloud")}
									{source.label}
									{@render hostingPill(source.hosting === "cloud")}
								</h4>
								{#if source.connected}
									<span class="ml-auto text-sm text-green-400">{source.transferReady ? "Ready" : "Profile ready"}</span>
								{:else}
									<span class="ml-auto text-sm text-gray-400">Not connected · <a href="#connect-source" onclick={() => { helpOpen = true; }} class="text-blue-400 hover:underline">How to connect</a></span>
								{/if}
							</div>
							{#if source.facts}
								{@render facts(source.host, "Scope", source.facts.scope, source.facts.fact[0], source.facts.fact[1])}
							{/if}
							{#if source.id === "ghes" && enterprise}
								{#if source.host === enterprise.host}
									<p class="mt-2 text-sm text-gray-400">Same appliance as your GitHub Enterprise Server target.</p>
								{:else if !source.connected}
									<p class="mt-2 text-sm text-gray-400">Your GHES target <span class="text-machine wrap-anywhere">{enterprise.host}</span> can also be a source. Reuse its site administrator token to profile every organization on the appliance.</p>
								{/if}
							{/if}
						</div>
					{/each}
				</section>
			{/each}
		</div>
		<details bind:open={helpOpen} class="text-sm text-gray-400">
			<summary id="connect-source" class="w-fit cursor-pointer hover:text-gray-100">How to connect a source</summary>
			<ul class="mt-2 space-y-2 wrap-anywhere pl-4">
				{#each data.groups as group (group.provider)}
					<li>{group.name}: use <code class="text-machine">{group.settings}_CLOUD_SOURCE_*</code> for cloud, or <code class="text-machine">{group.settings}_SOURCE_*</code> with <code class="text-machine">{group.settings}_SOURCE_URL</code> for self-hosted.</li>
				{/each}
				<li>Set <code class="text-machine">GITLAB_CLOUD_SOURCE_GROUPS</code> for the GitLab.com enterprise group or <code class="text-machine">BITBUCKET_CLOUD_SOURCE_WORKSPACE</code> to pin a Bitbucket Cloud workspace.</li>
				{#if enterprise}
					<li>To profile the GHES target, set <code class="text-machine">GITHUB_SOURCE_URL</code> to <span class="text-machine">{enterprise.host}</span> (as an HTTPS URL) and use its site administrator token.</li>
				{/if}
			</ul>
		</details>
	</section>

	<section id="targets" class="space-y-3" aria-labelledby="migration-target-heading">
		<div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
			<div>
				<h2 id="migration-target-heading" class="text-lg font-semibold">Targets</h2>
				<p class="mt-1 text-sm text-gray-400">Where migrations land, and which connected sources can reach each one.</p>
			</div>
		</div>
		{#each data.targets as target (target.id)}
			<article class="overflow-hidden rounded-lg border border-gray-700" aria-label={target.title}>
				<div class="p-4">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<h3 class="flex flex-wrap items-center gap-2 text-sm font-semibold">
							<Octicon name="mark-github" class="size-[18px] shrink-0" />
							{@render hosting(target.cloud)}
							{target.title}
							{@render hostingPill(target.cloud)}
						</h3>
						<span class="ml-auto text-sm {target.ready ? 'text-green-400' : 'text-yellow-400'}">{target.ready ? "Ready" : "Execution setup incomplete"}</span>
					</div>
					{@render facts(target.host, "Token reach", target.pinned ? `Limited by ${target.setting}` : "All organizations it can administer", "Credential", target.credential)}
					{#if target.targetIssues.length}
						<ul aria-label="Target configuration issues" class="mt-3 space-y-1 wrap-anywhere text-sm text-yellow-400">
							{#each target.targetIssues as issue (issue)}<li>{issue}</li>{/each}
						</ul>
					{/if}
				</div>
				<section class="space-y-2 border-t border-gray-700 px-4 py-3 text-sm" aria-label={`${target.title} organizations`}>
					<div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
						<h4 class="font-semibold">Organizations</h4>
						<p class="text-xs text-gray-400">Used by migrations, mappings and self-service</p>
					</div>
					<ul class="flex flex-wrap gap-2">
						{#each target.organizations as org (org)}
							<li class="inline-flex max-w-full items-center gap-1 rounded-full border border-gray-600 px-2 py-0.5">
								<span class="font-mono text-xs wrap-anywhere">{org}</span>
								{#if !target.pinned && canManageOrganizations}
									<form method="POST" action="?/remove" use:enhance>
										<input type="hidden" name="connection" value={target.key} />
										<input type="hidden" name="org" value={org} />
										<button type="submit" class="px-1 text-gray-400 hover:text-gray-100" aria-label={`Remove ${org}`}>×</button>
									</form>
								{/if}
							</li>
						{:else}
							<li class="text-gray-400">No organizations listed.</li>
						{/each}
					</ul>
					{#if target.pinned}
						<p class="text-xs text-gray-400">Set by <code>{target.setting}</code>. Clear it to manage this list here.</p>
					{:else if canManageOrganizations}
						<form method="POST" action="?/add" use:enhance>
							<input type="hidden" name="connection" value={target.key} />
							<label for={`org-${target.id}`} class="text-gray-400">Add an organization</label>
							<div class="mt-1 flex flex-wrap items-center gap-2">
								<input id={`org-${target.id}`} list={`options-${target.id}`} name="org" required placeholder="Choose or type a login" class="h-8 min-w-0 rounded-md border border-gray-600 bg-gray-950 px-2" />
								<datalist id={`options-${target.id}`}>{#each target.suggestions as org (org)}<option value={org}></option>{/each}</datalist>
								<button type="submit" class="setup-button setup-button-default">Add</button>
								<span class="text-xs text-gray-400">Suggestions come from the organizations this token can administer.</span>
							</div>
						</form>
					{/if}
					{#if form?.key === target.key}
						{#if form.error}<p role="alert" class="text-red-400">{form.error}</p>{:else}<p role="status" class="text-green-400">{form.success}</p>{/if}
					{/if}
				</section>
				<table class="w-full table-fixed text-left text-sm">
					<caption class="border-y border-gray-700 bg-gray-900 px-4 py-2 text-left text-gray-400">From each connected source</caption>
					<tbody>
						{#each target.routes as route (route.edition)}
							<tr class="border-gray-700 align-top not-first:border-t">
								<th scope="row" class="w-2/5 py-2.5 pr-2 pl-4 font-medium">{route.label}</th>
								<td class="py-2.5 pr-2 text-gray-400">{migrationMethod(target.cloud, route.edition)}</td>
								<td class="w-19 py-2.5 pr-4 text-right sm:w-24 {route.status === 'ready' ? 'text-green-400' : 'text-yellow-400'}">{route.status === "ready" ? "Ready" : "Blocked"}</td>
							</tr>
							{#if route.issues.length}
								<tr>
									<td colspan="3" class="px-4 pb-2.5 text-gray-400">
										<ul class="space-y-1 wrap-anywhere">
											{#each route.issues as issue (issue)}<li>{issue}</li>{/each}
										</ul>
									</td>
								</tr>
							{/if}
						{:else}
							<tr><td colspan="3" class="px-4 py-2.5 text-gray-400">No connected sources support this target.</td></tr>
						{/each}
					</tbody>
				</table>
				{#if !target.cloud}
					<p class="border-t border-gray-700 px-4 py-2.5 text-sm text-gray-400">GitHub sources migrate to GitHub Enterprise Cloud only, so they aren't listed here.</p>
				{/if}
			</article>
		{/each}
	</section>

	<section id="apply" class="scroll-mt-6 border-t border-gray-700 pt-6">
		<div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
			<div>
				<h2 class="flex items-center gap-2 text-base font-semibold text-gray-100"><Octicon name="terminal" size={16} class="text-gray-500" />Apply configuration</h2>
				<p class="mt-1 text-sm text-gray-400">After editing <code class="text-machine rounded bg-gray-800 px-1.5 py-0.5">.env</code>, recreate the service.</p>
				<code class="text-machine mt-3 block rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-300">docker compose up -d --force-recreate</code>
			</div>
			<div class="flex shrink-0 flex-wrap gap-2">
				<a href="/setup" class="setup-button setup-button-default"><Octicon name="sync" size={16} />Check again</a>
				<a href="/profile" class="setup-button setup-button-primary"><Octicon name="telescope" size={16} />{data.connectedCount ? "Start profile" : "Open profile"}</a>
			</div>
		</div>
	</section>
</div>

<style>
	.setup-button {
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

	.setup-button:focus-visible {
		outline: 2px solid var(--fgColor-accent);
		outline-offset: 2px;
	}

	.setup-button-default {
		border-color: var(--button-default-borderColor-rest);
		background: var(--button-default-bgColor-rest);
		color: var(--button-default-fgColor-rest);
	}

	.setup-button-default:hover {
		background: var(--button-default-bgColor-hover);
	}

	.setup-button-primary {
		border-color: var(--button-primary-borderColor-rest);
		background: var(--button-primary-bgColor-rest);
		color: var(--button-primary-fgColor-rest);
	}

	.setup-button-primary:hover {
		background: var(--button-primary-bgColor-hover);
	}
</style>