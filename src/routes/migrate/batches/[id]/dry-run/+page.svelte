<script lang="ts">
	import { tick } from "svelte";
	import { goto, invalidateAll } from "$app/navigation";
	import CompactButton from "$lib/components/CompactButton.svelte";
	import Octicon from "$lib/components/Octicon.svelte";
	import { shareMessages } from "$lib/migrate/batch-import-preview";
	import { destinationUnlockMessage } from "$lib/migrate/verification";
	import AssignedReview, { type ReviewedPreview } from "../../../new/AssignedReview.svelte";
	import type { PageData } from "./$types";
	import { resultGroups } from "./presentation";

	let { data: saved }: { data: PageData } = $props();
	type Preview = ReviewedPreview & { result?: Pick<PageData, "repositories" | "selectionKey"> };
	let reviewed = $state<{ id: string; preview?: Preview }>();
	let reviewing = $state<string>();
	let reviewButton: HTMLButtonElement | undefined;
	const request = $derived(JSON.stringify({ resultId: saved.id }));
	const preview = $derived(reviewed?.id === saved.id ? reviewed.preview : undefined);
	const stale = $derived(reviewed?.id === saved.id && !preview);
	const data = $derived({ ...saved, ...preview?.result });

	async function finishReview(body: string, next?: Preview) {
		if (body !== request) return;
		reviewing = undefined;
		reviewed = { id: saved.id, preview: next?.result ? next : undefined };
		expanded = {};
		failure = next?.result ? "" : "The selection could not be verified. Check your assignments and review mappings again.";
		await tick();
		reviewButton?.focus();
	}

	const groups = $derived(resultGroups(data));
	const total = $derived(data.repositories.length);
	const ready = $derived(data.repositories.filter((row) => row.status === "ready").length);
	const limitedShares = $derived(data.repositories.some((r) => r.shareAccess === "limited"));
	const attention = $derived([
		data.repositories.some((r) => r.shareAccess && r.shareAccess !== "limited") && "GitLab project shares",
		data.repositories.some((row) => row.exportSizeUnknown) && "profiled export sizes",
		data.repositories.some((r) => r.source !== "readable") && "source access",
		data.repositories.some((r) => r.targetName !== "available") && "target names",
		data.repositories.some((r) => r.visibility !== "allowed") && "visibility",
		data.repositories.some((r) => r.people.missing || r.people.lookupUnavailable || r.people.coverage !== "exact") && "people mappings",
		data.repositories.some((r) => r.teams.missing || r.teams.coverage !== "exact") && "team mappings",
	].filter(Boolean).join(", "));
	let expanded = $state<Record<number, boolean>>({});
	let pending = $state<"rerun" | "ready" | "all" | null>(null);
	let failure = $state("");

	async function submit(action: "rerun" | "ready" | "all") {
		if (pending) return;
		pending = action;
		failure = "";
		try {
			const response = await fetch(action === "rerun" ? "/api/migrate/batches/dry-run" : "/api/migrate/batches", {
				method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify({ resultId: data.id, ...(action !== "rerun" && { migrate: action, selectionKey: data.selectionKey, reviewId: preview?.reviewId }) }),
			});
			if (!response.ok && preview && action !== "rerun") {
				if (action === "ready" && response.status === 409) {
					failure = "Check the ready repositories separately in Readiness. This selection’s approvals do not apply to a subset.";
					return;
				}
				pending = null;
				return await finishReview(request);
			}
			if (!response.ok) throw new Error();
			const result = await response.json();
			if (typeof result.id !== "string" || !result.id) throw new Error();
			await goto(`/migrate/batches/${encodeURIComponent(result.id)}${action === "rerun" ? "/dry-run" : ""}`);
			reviewed = undefined;
			expanded = {};
		} catch {
			failure = action !== "rerun" ? "Could not start this migration. Run the dry run again to check readiness and access." : "Could not repeat the dry run. Check your access and try again.";
		} finally {
			pending = null;
		}
	}
</script>

<svelte:head><title>Dry run · Batch Migration</title></svelte:head>

<div class="space-y-6">
	<header>
		<div class="flex flex-wrap items-center gap-3">
			<h1 class="text-2xl font-bold text-gray-50">Batch Migration</h1>
			<span class="rounded-full border border-blue-400/50 px-2 text-xs font-semibold text-blue-400">Dry run</span>
		</div>
		<p class="mt-2 text-sm text-gray-400">{total} {total === 1 ? "repository" : "repositories"}{data.imports ? ` in ${groups.length} ${groups.length === 1 ? "import" : "imports"}` : ""} · {data.source} to {data.targetOrg} on GHES</p>
	</header>
	<section aria-label="Readiness summary">
		<div class="flex flex-wrap items-center justify-between gap-4 rounded-md border border-gray-700 bg-gray-950/40 p-4">
			<div>
				<h2 class="text-lg font-semibold">{ready} of {total} {total === 1 ? "repository is" : "repositories are"} ready</h2>
				{#if attention || !limitedShares}<p class="text-sm text-gray-400">{attention ? `Check ${attention}.` : "All checks passed."}</p>{/if}
				{#if limitedShares}<p class="text-sm text-amber-400">{shareMessages.limited}</p>{/if}
			</div>
			<div class="flex flex-wrap gap-2 [&_button:disabled]:cursor-default [&_button:disabled]:opacity-50">
				{#if saved.assignedPath}
					<button type="button" class="compact-neutral-action" disabled={!!pending}
						onclick={(event) => { failure = ""; reviewButton = event.currentTarget; reviewing = request; }}>{stale ? "Review mappings again" : "Review mappings"}</button>
				{/if}
				<CompactButton onclick={() => submit("rerun")} disabled={!!pending}><Octicon name="sync" size={16} class="mr-1" />{pending === "rerun" ? "Checking…" : "Dry run again"}</CompactButton>
				<CompactButton disabled={!!pending || stale || ready === 0 || (!!preview && ready === total)} onclick={() => submit("ready")}>{pending === "ready" ? "Starting…" : `Migrate the ${ready} ready`}</CompactButton>
				<CompactButton disabled={!!pending || stale || ready !== total} onclick={() => submit("all")}>{pending === "all" ? "Starting…" : `Migrate all ${total}`}</CompactButton>
			</div>
			{#if preview?.decisions?.message}<p role="status" class="w-full text-sm text-amber-400">{preview.decisions.message}</p>{/if}
			{#if failure}<p role="alert" class="w-full text-sm text-red-400">{failure}</p>{/if}
		</div>
		<p class="mt-2 text-sm text-gray-300">{destinationUnlockMessage(data.holdForVerification)}</p>
		{#if saved.archiveMappingReview}
			<p class="mt-2 text-sm text-gray-400">Migration creates a fresh export and checks it before upload for new identities.</p>
		{:else}
		<p class="mt-2 text-sm text-gray-400">A dry run doesn’t export, so a problem that only shows while exporting or importing still shows in the real run, which checks the archive before upload.</p>
		{/if}
	</section>
	{#if saved.archiveMappingReview?.length && !preview?.reviewId}
		<section aria-labelledby="archive-mappings-title" class="space-y-3 rounded-md border border-gray-700 p-4">
			<h2 id="archive-mappings-title" class="text-base font-semibold">Mappings from the dry run</h2>
			{#each saved.archiveMappingReview as group (group.repositories.join("\0"))}
				<div class="space-y-1">
					<p class="break-all text-sm text-gray-400">{group.repositories.join(", ")}</p>
					<ul class="list-inside list-disc space-y-1 text-sm">
						{#each group.unresolved as identity (`${identity.kind}:${identity.name}`)}
							<li class="break-all">{identity.kind === "user" ? "User" : "Team"} · {identity.name}</li>
						{/each}
					</ul>
				</div>
			{/each}
			{#if saved.archiveMappingsUrl}
				<CompactButton href={saved.archiveMappingsUrl}>Open Mappings</CompactButton>
			{:else if !saved.assignedPath}
				<p class="text-sm text-gray-400">Ask an administrator to save these mappings.</p>
			{/if}
			<CompactButton onclick={() => invalidateAll()}>Refresh saved mappings</CompactButton>
		</section>
	{/if}
	{#if reviewing === request && saved.assignedPath}
		<AssignedReview body={request} reviewId={preview?.reviewId}
			path={saved.assignedPath}
			repositories={data.repositories.map(row => row.sourceRepo)} finish={finishReview} />
	{/if}
	<section class="space-y-3">
		<h2 class="text-lg font-semibold">{data.imports ? "Imports" : "Repository checks"}</h2>
		{#if !data.imports}<p class="text-sm text-gray-400">Import grouping is unavailable without profiled export sizes.</p>{/if}
		{#each groups as group (group.number)}
			{@const problems = group.problems.length}
			{@const visible = expanded[group.number] ? group.members : problems ? group.problems : group.members.slice(0, 1)}
			<article class="overflow-hidden rounded-md border border-gray-700 {problems ? group.peopleOnly ? 'border-t-orange-400' : 'border-t-red-400' : ''}">
				<header class="flex flex-wrap items-center gap-2 bg-gray-800/50 px-4 py-3">
					<Octicon name="package" size={16} />
					<h3 class="font-semibold">{data.imports ? `Import ${group.number}` : "Repositories"}</h3>
					<span class="text-sm {problems ? group.peopleOnly ? 'text-orange-400' : 'text-red-400' : 'text-green-400'}">{group.peopleOnly ? "People to map" : problems ? `${problems} ${problems === 1 ? "problem" : "problems"}` : "Ready"}</span>
				</header>
				<ul>
					{#each visible as row (row.targetRepo)}
						<li class="grid gap-x-4 gap-y-1 border-t border-gray-700 px-4 py-2 text-sm [overflow-wrap:anywhere] sm:grid-cols-3">
							<span class="font-mono">{row.sourceRepo}</span>
							<span class="font-mono text-gray-400">{data.targetOrg}/{row.targetRepo}</span>
							<span class="sm:text-right {row.reasons.length ? 'text-orange-400' : 'text-green-400'}">{row.reasons.join(" · ") || "Ready"}</span>
						</li>
					{/each}
				</ul>
				{#if visible.length < group.members.length || expanded[group.number]}
					<div class="flex items-center justify-between gap-2 border-t border-gray-700 px-4 py-2 text-xs text-gray-400">
						Showing {visible.length} of {group.members.length} repositories
						<CompactButton aria-expanded={!!expanded[group.number]} onclick={() => expanded[group.number] = !expanded[group.number]}>{expanded[group.number] ? "Show fewer" : "Show all"}</CompactButton>
					</div>
				{/if}
			</article>
		{/each}
	</section>
</div>
