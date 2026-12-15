<script lang="ts">
	import Octicon from "$lib/components/Octicon.svelte";
	import type { BatchImportPreview } from "$lib/migrate/batch-import-preview";
	import { getSourceProjectIdentity } from "$lib/source-provider";
	import type { NewMigrationController } from "./workflow.svelte";

	let { controller, preview, previewError, previewPending }: {
		controller: NewMigrationController;
		preview: BatchImportPreview | null;
		previewError: string;
		previewPending: boolean;
	} = $props();
	let openImport = $state<number | null>(null);
	let showAll = $state(false);

	function toggleImport(index: number) {
		openImport = openImport === index ? null : index;
		showAll = false;
	}

	function projects(repositories: BatchImportPreview["imports"][number]["repositories"]) {
		const provider = controller.assignedPath?.sourceProvider ?? (controller.sourceProvider || "github");
		return [...new Set(repositories.map(({ sourceRepo }) =>
			getSourceProjectIdentity(provider, sourceRepo).namespace,
		))].join(", ");
	}

	const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

	function formatSize(bytes: number) {
		if (bytes >= 1e9) return `${sizeFormat.format(bytes / 1e9)} GB`;
		if (bytes >= 1e6) return `${sizeFormat.format(bytes / 1e6)} MB`;
		if (bytes >= 1e3) return `${sizeFormat.format(bytes / 1e3)} KB`;
		return `${bytes} B`;
	}
</script>

<section class="border-b border-gray-700 px-5 py-6 lg:px-7" aria-labelledby="import-preview-heading">
	<div class="flex flex-wrap items-start justify-between gap-3">
		<h3 id="import-preview-heading" class="text-sm font-semibold text-gray-100">Imports on GitHub Enterprise Server</h3>
		<label class="flex cursor-pointer items-center gap-2 text-sm text-gray-200">
			<input type="checkbox" role="switch" disabled={controller.submitting} aria-checked={controller.groupRepositories} bind:checked={controller.groupRepositories}
				onchange={() => { openImport = null; showAll = false; }}
				class="peer sr-only" />
			<span aria-hidden="true" class="relative h-5 w-9 shrink-0 rounded-full bg-gray-700 after:absolute after:left-0.5 after:top-0.5 after:h-4 after:w-4 after:rounded-full after:bg-white peer-checked:bg-blue-600 peer-checked:after:translate-x-4 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-blue-400"></span>
			Group repositories into shared imports
		</label>
	</div>
	{#if previewPending}
		<p class="mt-3 text-sm text-gray-400" role="status">Planning imports…</p>
	{:else if previewError}
		<p class="mt-3 break-words text-sm text-red-400" role="alert">{previewError}</p>
	{:else if preview}
		{@const count = preview.repositoryCount}
		{@const imports = controller.groupRepositories ? preview.imports.length : count}
		<p class="mt-2 text-xl font-semibold text-gray-100">{count} {count === 1 ? "repository" : "repositories"} in {imports} {imports === 1 ? "import" : "imports"}</p>
		{#if controller.groupRepositories}
			<p class="mt-1 text-sm text-gray-400">
				Each import holds up to 50 repositories and 20 GB, keeping projects together where they fit.
				GHES runs one import at a time, with about 8 minutes of fixed appliance time per import.
			</p>
			<div class="mt-4 overflow-hidden rounded-md border border-gray-700">
				<table class="w-full table-fixed text-left text-xs">
					<thead class="bg-gray-900 text-gray-400">
						<tr>
							<th scope="col" class="w-[5.25rem] p-2 sm:w-1/4">Import</th>
							<th scope="col" class="p-2">From</th>
							<th scope="col" class="w-[5.5rem] px-1 py-2 text-right sm:w-24 sm:px-2">Repositories</th>
							<th scope="col" class="w-14 p-2 text-right sm:w-24">Size</th>
						</tr>
					</thead>
					<tbody class="text-gray-200">
						{#each preview.imports as entry, index (index)}
							<tr class="border-t border-gray-700 bg-gray-900/55">
								<td class="p-2">
									<button type="button" class="inline-flex min-h-8 items-center gap-1 whitespace-nowrap rounded px-1 text-left font-semibold hover:bg-gray-800"
										onclick={() => toggleImport(index)} aria-expanded={openImport === index}>
										<Octicon name={openImport === index ? "chevron-down" : "chevron-right"} size={12} />
										Import {index + 1}
									</button>
								</td>
								<td class="p-2 [overflow-wrap:anywhere]">{projects(entry.repositories)}</td>
								<td class="p-2 text-right tabular-nums">{entry.repositories.length}</td>
								<td class="p-2 text-right tabular-nums">{formatSize(entry.sizeBytes)}</td>
							</tr>
							{#if entry.oversized}
								<tr class="bg-gray-900/55"><td colspan="4" class="px-3 pb-2 text-gray-400">On its own: over the 20 GB import limit</td></tr>
							{/if}
							{#if openImport === index}
								<tr class="border-t border-gray-700">
									<td colspan="4">
										<ul class="divide-y divide-gray-800" aria-label={`Repositories in import ${index + 1}`}>
											{#each (showAll ? entry.repositories : entry.repositories.slice(0, 5)) as repository (`${repository.sourceRepo}:${repository.targetRepo}`)}
												<li class="grid gap-1 px-3 py-2 [overflow-wrap:anywhere] sm:grid-cols-[minmax(0,1fr)_5rem_minmax(0,1fr)] sm:gap-3">
													<span class="font-mono">{repository.sourceRepo}</span>
													<span class="text-gray-400">{formatSize(repository.sizeBytes)}</span>
													<span class="font-mono text-blue-400">{controller.assignedPath?.targetOrg ?? controller.targetOrg}/{repository.targetRepo}</span>
												</li>
											{/each}
										</ul>
										{#if entry.repositories.length > 5}
											<div class="flex items-center justify-between gap-2 border-t border-gray-800 px-3 py-2">
												<span class="text-gray-400">Showing {showAll ? entry.repositories.length : 5} of {entry.repositories.length} repositories</span>
												<button type="button" class="rounded-md border border-gray-700 px-3 py-1.5 hover:bg-gray-800" onclick={() => (showAll = !showAll)}>
													{showAll ? "Show fewer" : "Show all"}
												</button>
											</div>
										{/if}
									</td>
								</tr>
							{/if}
						{/each}
					</tbody>
				</table>
			</div>
			<p class="mt-3 text-xs text-gray-400">
				Before each import is uploaded, the app checks that every listed repository is in the export.
				If one is missing, that import stops and names it. Nothing from it is uploaded.
			</p>
		{/if}
	{/if}
</section>
